// Works out what a repo holds from package.json, config file names, env example
// key names and a search through the source. File text never leaves this module:
// only provider names, env key names, paths and line numbers do.

import path from "node:path";
import { readSupabaseSql } from "./audit-sql.js";
import { ENV_EXAMPLES } from "./audit-walk.js";

const SOURCE_EXT = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"]);
const MAX_ENV_KEYS = 100;
const MAX_KEY_LENGTH = 100;

export const isSource = (rel) => {
  const name = path.posix.basename(rel);
  return !name.toLowerCase().startsWith(".env") && SOURCE_EXT.has(path.posix.extname(name));
};

// What to look for in source files.
const SOURCE_SIGNALS = {
  supabaseAuth: [/supabase[\s\S]{0,40}auth/i, /auth\.signIn/],
  firebaseAuth: [/getAuth\(/, /firebase\/auth/],
  customAuth: [/bcrypt|argon2|jsonwebtoken|iron-session|lucia/],
  stripeWebhook: [/stripe\.webhooks\.constructEvent(Async)?\s*\(/],
  paddleWebhook: [/verifyWebhook|webhookSignature/i],
  pricing: [/\/pricing|PricingTable|<Pricing/],
  deletion: [/delete[\s_-]?account/i, /DELETE[\s\S]{0,30}\/api\/(account|user)/i, /deleteUser\s*\(/],
  dataExport: [/export[\s_-]?(my[\s_-]?)?data/i, /data[\s_-]?export/i, /downloadMyData/i],
  // What real account deletion also has to do: remove the sign-in, stop the
  // billing, remove the stored files.
  supabaseUserDelete: [/auth\s*\.\s*admin\s*\.\s*deleteUser\s*\(/],
  anyUserDelete: [/deleteUser\s*\(/],
  clerkUserDelete: [/\busers\s*\.\s*deleteUser\s*\(/],
  stripeCancel: [/subscriptions\s*\.\s*(?:cancel|del)\s*\(/],
  otherCancel: [/cancelSubscription\s*\(/, /subscriptions\s*\.\s*cancel\s*\(/],
  storageUse: [/\.storage\s*\.\s*from\s*\(/, /getStorage\s*\(/],
  storageRemove: [/\.storage[\s\S]{0,200}?\.remove\s*\(/, /deleteObject\s*\(/],
};

// Env names a browser build is given; one of these naming a secret puts it in
// every visitor's browser.
const BROWSER_SECRET = /^(?:NEXT_PUBLIC|VITE|EXPO_PUBLIC|REACT_APP)_(?:[A-Z0-9]+_)*?(?:SECRET|SERVICE_ROLE|PRIVATE_KEY)(?:_|$)/;
// Names the hosting platform or the tools set by themselves.
const PLATFORM_ENV = /^(?:NODE_ENV|NEXT_RUNTIME|CI|PORT|VERCEL(?:_[A-Z0-9_]+)?)$/;
// process.env.NAME, process.env["NAME"] and Vite's meta env; a name ends where an
// identifier ends, so the start of a longer token is never taken. The [o] keeps
// this line from reading as a module statement to the allowed-modules test.
const ENV_READ = /\b(?:process\.env|imp[o]rt\.meta\.env)\.([A-Z][A-Z0-9_]*)(?![\w$])|\bprocess\.env\[\s*["'`]([A-Z][A-Z0-9_]*)["'`]\s*\]/g;
const USE_CLIENT = /^\s*["']use client["']/;
// The service-role key's own name, not any word that starts with it.
const SERVICE_ROLE = /\b[A-Z0-9_]*SERVICE_ROLE(?:_KEY|_SECRET)?\b/;

/**
 * Whether `index` sits inside a quoted string on its line, so text there is not code.
 * A `${` right before it starts code inside a template.
 */
function inString(code, index) {
  let quote = null;
  for (let at = code.lastIndexOf("\n", index - 1) + 1; at < index; at += 1) {
    if (quote && code[at] === "\\") at += 1;
    else if (quote ? code[at] === quote : "\"'`".includes(code[at])) quote = quote ? null : code[at];
  }
  // Only a template has code inside it; in an ordinary quoted string a `${` is text.
  if (quote === "`" && /\$\{\s*$/.test(code.slice(Math.max(0, index - 8), index))) return false;
  return quote !== null;
}
// A local address with a scheme or a port, or a Vercel preview host.
const PREVIEW_ADDRESSES = [
  ["local", /\bhttps?:\/\/(?:localhost|127\.0\.0\.1)(?![\w.-])|(?<![\w.-])(?:localhost|127\.0\.0\.1):\d{2,5}(?!\d)/],
  ["preview", /(?<![\w-])[a-z0-9-]+\.vercel\.app(?![\w-])/i],
];
const MAX_PER_KIND = 20;

// Whole words only. A letter or digit on either side makes it another word;
// "_" and "-" separate words, so "patient_id" still counts.
const words = (list) => new RegExp("(?<![a-z0-9])(?:" + list.join("|") + ")(?![a-z0-9])", "i");

const SENSITIVE = {
  health: words(["hipaa", "phi", "medical", "health[\\s_-]?records?", "patients?", "diagnosis", "diagnoses", "diagnosed"]),
  finance: words(["plaid", "stripe[\\s_-]?issuing", "ach", "routing[\\s_-]?numbers?", "brokerage", "securities", "kyc", "aml"]),
  children: words(["coppa", "under[\\s_-]?13", "kids?[\\s_-]?mode", "child[\\s_-]?accounts?", "children[\\s_-]?accounts?"]),
  education: words(["ferpa", "student[\\s_-]?records?", "school[\\s_-]?districts?"]),
  location: words([
    "geolocation",
    "precise[\\s_-]?location",
    "gps[\\s_-]?(?:track|tracks|tracked|tracker|tracking)",
    "lat[\\s_-]?long",
    "latitude[\\s_-]?longitude",
  ]),
  biometrics: words(["biometric", "biometrics", "face[\\s_-]?recognition", "fingerprint", "faceid"]),
  employment: words([
    "eeoc",
    "background[\\s_-]?checks?",
    "hiring[\\s_-]?decisions?",
    "ssn",
    "social[\\s_-]?security[\\s_-]?numbers?",
  ]),
};

// A tool's settings can name a thing (a permissions header, say) without the
// product holding that kind of data. Lock files are never searched at all.
const CONFIG_FILE = /\.config\./i;

// Comments are blanked so a mention in a comment does not count. Line breaks are
// kept so line numbers stay true. One pass, so odd input cannot stall it.
export function stripComments(source) {
  let out = "";
  let from = 0;
  for (;;) {
    const open = source.indexOf("/*", from);
    const close = open < 0 ? -1 : source.indexOf("*/", open + 2);
    if (close < 0) break;
    out += `${source.slice(from, open)} ${source.slice(open, close).replace(/[^\n]/g, "")}`;
    from = close + 2;
  }
  return (out + source.slice(from)).replace(/(?<!:)\/\/[^\n]*/g, "");
}

const lineAt = (text, index) => text.slice(0, index).split("\n").length;

/** Search each source file once; keep the first place each signal appears. */
function searchSources(files, read) {
  const wanted = [
    ...Object.entries(SOURCE_SIGNALS),
    ...Object.entries(SENSITIVE).map(([name, re]) => [`sensitive:${name}`, [re]]),
  ];
  const found = new Map();
  const envReads = new Map();
  const browserSecretReads = new Map();
  const serviceRoleInBrowser = [];
  const previewAddresses = [];
  const pages = { openGraph: null, canonical: null, noindex: null, headers: null };
  const dataFolders = new Map();
  let databaseLiteral = null;
  let sourceCount = 0;
  for (const rel of files.filter(isSource)) {
    const raw = read(rel);
    if (raw === null) continue;
    sourceCount++;
    const code = stripComments(raw);
    const isConfig = CONFIG_FILE.test(path.posix.basename(rel));
    const place = (match) => (match ? { path: rel, line: lineAt(code, match.index) } : null);
    pages.openGraph ??= place(OPEN_GRAPH.exec(code));
    pages.canonical ??= place(CANONICAL.exec(code));
    pages.noindex ??= place(NOINDEX.exec(code));
    if (NEXT_CONFIG.test(path.posix.basename(rel)) || MIDDLEWARE.test(rel)) {
      pages.headers ??= place(HEADER_NAMES.exec(code) ?? (NEXT_CONFIG.test(path.posix.basename(rel)) ? HEADERS_FUNCTION.exec(code) : null));
    }
    for (const { folder, line } of localDataFolders(code)) {
      if (!dataFolders.has(folder) && dataFolders.size < MAX_PER_KIND) dataFolders.set(folder, { path: rel, line });
    }
    databaseLiteral ??= place(DATABASE_LITERAL.exec(code));
    for (const match of code.matchAll(ENV_READ)) {
      const name = match[1] ?? match[2];
      if (name.length > MAX_KEY_LENGTH || inString(code, match.index)) continue;
      const at = () => ({ path: rel, line: lineAt(code, match.index) });
      if (!envReads.has(name) && envReads.size < MAX_ENV_KEYS) envReads.set(name, at());
      // Kept apart from the list above, so a long list cannot crowd one out.
      if (BROWSER_SECRET.test(name) && !browserSecretReads.has(name) && browserSecretReads.size < MAX_PER_KIND) {
        browserSecretReads.set(name, at());
      }
    }
    const serviceRole = USE_CLIENT.test(code) ? SERVICE_ROLE.exec(code) : null;
    if (serviceRole && serviceRoleInBrowser.length < MAX_PER_KIND) {
      serviceRoleInBrowser.push({ path: rel, line: lineAt(code, serviceRole.index) });
    }
    for (const [kind, re] of isConfig ? [] : PREVIEW_ADDRESSES) {
      const match = re.exec(code);
      if (match && previewAddresses.length < MAX_PER_KIND) previewAddresses.push({ kind, path: rel, line: lineAt(code, match.index) });
    }
    for (const [name, patterns] of wanted) {
      if (isConfig && name.startsWith("sensitive:")) continue;
      if (found.has(name)) continue;
      for (const re of patterns) {
        const match = re.exec(code);
        if (!match) continue;
        found.set(name, { path: rel, line: lineAt(code, match.index) });
        break;
      }
    }
  }
  return {
    found,
    sourceCount,
    envReads,
    browserSecretReads,
    serviceRoleInBrowser,
    previewAddresses,
    pages,
    dataFolders,
    databaseLiteral,
  };
}

/** package.json as {state, deps: Map of name to line number or null}. */
function readPackage(has, read) {
  const deps = new Map();
  if (!has("package.json")) return { state: "absent", deps };
  const raw = read("package.json");
  let pkg = null;
  try {
    pkg = JSON.parse(raw);
  } catch {
    /* reported as unreadable */
  }
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) return { state: "unreadable", deps };
  const lines = raw.split("\n");
  for (const section of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies]) {
    if (!section || typeof section !== "object") continue;
    for (const name of Object.keys(section)) {
      const key = `${JSON.stringify(name)}:`;
      const at = lines.findIndex((line) => line.replace(/"\s+:/, '":').includes(key));
      deps.set(name, at < 0 ? null : at + 1);
    }
  }
  return { state: "ok", deps };
}

/** Where the quote closes in `line` from `from` on, or -1. A backslash escapes the next character. */
function closingQuote(line, from, quote) {
  for (let at = from; at < line.length; at += 1) {
    if (line[at] === "\\") at += 1;
    else if (line[at] === quote) return at;
  }
  return -1;
}

/**
 * Key NAMES from one env example file. The value is dropped here. Lines that
 * continue a quoted or PEM value are skipped, so a piece of a value is never
 * mistaken for a name.
 */
export function envKeys(text) {
  const keys = [];
  let quote = null;
  let pem = false;
  text.split(/\r?\n/).forEach((line, i) => {
    if (pem) {
      if (line.includes("-----END")) {
        pem = false;
        quote = null;
      }
      return;
    }
    if (quote) {
      if (closingQuote(line, 0, quote) >= 0) quote = null;
      return;
    }
    const name = /^\s*([A-Z][A-Z0-9_]*)\s*=/.exec(line)?.[1];
    if (name && name.length <= MAX_KEY_LENGTH) keys.push({ name, line: i + 1 });
    const opened = /^[^#=]*=\s*(["'`])/.exec(line);
    if (opened && closingQuote(line, opened[0].length, opened[1]) < 0) quote = opened[1];
    if (line.includes("-----BEGIN") && !line.includes("-----END")) pem = true;
  });
  return keys;
}

// ---- what a job never commits, and where code keeps local data ----------------

const ENV_FILE = /^\.env(?:\..+)?$/i;
const ENV_EXAMPLE = /\.(?:example|sample|template)$/i;
const DATABASE_FILE = /\.(?:db|db-journal|db-wal|db-shm)$|\.sqlite[^/]*$/i;

/** "an env file", "a database file" or null, from the file's name alone. */
export function keptOutKind(rel) {
  const name = rel.split("/").at(-1);
  if (ENV_FILE.test(name) && !ENV_EXAMPLE.test(name)) return "an env file";
  if (DATABASE_FILE.test(name)) return "a database file";
  return null;
}

// A statement that writes files, or names where data is kept. Best effort: a
// folder named some other way is not seen, and the ignore-file line is the net.
const WRITES = /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|mkdir(?:Sync)?|createWriteStream|Database)\s*\(|\bopen(?:Sync)?\s*\([^)\n]*["'`][wa]x?\+?["'`]/;
const DATA_DIR = /data_?dir/i;
const MKDIR_FIRST = /\bmkdir(?:Sync)?\s*\(\s*(["'`])([^"'`\n]*)\1/g;
const JOIN_CALL = /\b(?:join|resolve)\s*\(/g;
const LITERAL = /(["'`])((?:(?!\1)[^\\\n])*)\1/g;
const NOT_FOLDERS = new Set(["utf8", "utf-8", "ascii", "base64", "base64url", "hex", "latin1", "binary", "ucs2", "utf16le"]);
const PLAIN_FOLDER = /^[A-Za-z0-9_-]{2,40}$/;
const hasExtension = (part) => /^\.?[^.]+\.[A-Za-z0-9]{1,8}$/.test(part) || /^[^.].*\.[A-Za-z0-9]{1,8}$/.test(part);

/** The folder a path literal names (its file part dropped), or null when it names none here. */
function folderOf(text) {
  if (!text || text.length > 80 || /\$\{|:\/\/|\s|\.\.|^[/\\]|^[A-Za-z]:/.test(text)) return null;
  const parts = text.replace(/^\.\//, "").split("/").filter(Boolean);
  if (parts.length && hasExtension(parts.at(-1))) parts.pop();
  if (!parts.length || parts.some((part) => part === ".")) return null;
  return parts.join("/");
}

/** The arguments of the call whose "(" ends at `from`, as text, split at top-level commas. */
function callArguments(code, from) {
  const args = [];
  let depth = 0;
  let current = "";
  let quote = null;
  for (let at = from; at < code.length && at < from + 400; at += 1) {
    const char = code[at];
    if (quote) {
      if (char === "\\") {
        current += char + (code[at + 1] ?? "");
        at += 1;
        continue;
      }
      if (char === quote) quote = null;
    } else if ("\"'`".includes(char)) quote = char;
    else if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) {
      if (depth === 0) return [...args, current.trim()];
      depth -= 1;
    } else if (char === "," && depth === 0) {
      args.push(current.trim());
      current = "";
      continue;
    } else if (char === "\n") break;
    current += char;
  }
  return null;
}

/**
 * Folders the code names as where it writes local data, with their line: a path in a
 * statement that writes files, the literal parts of a join or resolve there, the first
 * argument of a mkdir, or the default of a setting named like DATA_DIR.
 */
export function localDataFolders(code) {
  const found = new Map();
  const add = (folder, line) => {
    if (folder && !found.has(folder) && found.size < MAX_PER_KIND) found.set(folder, line);
  };
  code.split("\n").forEach((text, i) => {
    const line = i + 1;
    const dataDir = DATA_DIR.test(text);
    if (!dataDir && !WRITES.test(text)) return;
    const inCalls = new Set();
    for (const match of text.matchAll(JOIN_CALL)) {
      const args = callArguments(text, match.index + match[0].length);
      if (!args) continue;
      const literal = (arg) => /^(["'`])((?:(?!\1)[^\\])*)\1$/.exec(arg)?.[2];
      const first = args.findIndex((arg) => literal(arg) !== undefined);
      if (first < 0) continue;
      const parts = [];
      for (const arg of args.slice(first)) {
        const value = literal(arg);
        if (value === undefined) break;
        inCalls.add(value);
        parts.push(value);
      }
      add(folderOf(parts.join("/")), line);
    }
    for (const match of text.matchAll(MKDIR_FIRST)) {
      if (PLAIN_FOLDER.test(match[2])) add(match[2], line);
    }
    for (const match of text.matchAll(LITERAL)) {
      const value = match[2];
      if (inCalls.has(value) || NOT_FOLDERS.has(value.toLowerCase())) continue;
      if (value.includes("/") || value.startsWith(".")) add(folderOf(value), line);
      else if (dataDir && PLAIN_FOLDER.test(value) && !/^[A-Z0-9_]+$/.test(value)) add(value, line);
    }
  });
  return [...found].map(([folder, line]) => ({ folder, line }));
}

/** Whether `rel` lies inside `folder`, compared as the helper compares paths. */
export const isInsideFolder = (rel, folder) => rel.toLowerCase().startsWith(`${folder.toLowerCase()}/`);

// Whether the ignore files cover a path is put to git itself (git check-ignore), by the caller: this module
// starts no program. Probes are path names only; a folder is probed by a name inside it.
export const PROBE = "vladz-probe";

// ---- a web app's pages ---------------------------------------------------------

const OPEN_GRAPH = /\bopenGraph\b|["'`]og:[a-z]/;
const CANONICAL = /\bcanonical\b/;
const NOINDEX = /\brobots\s*:\s*\{[^}]*\bindex\s*:\s*false\b|\bnoindex\b/i;
const NEXT_CONFIG = /^next\.config\.(?:js|mjs|cjs|ts|mts)$/;
const MIDDLEWARE = /^(?:src\/)?(?:middleware|proxy)\.(?:js|mjs|ts)$/;
const HEADERS_FUNCTION = /\bheaders\s*\(/;
const HEADER_NAMES = /Content-Security-Policy|X-Frame-Options|X-Content-Type-Options|Strict-Transport-Security|Referrer-Policy|Permissions-Policy/i;
const ROBOTS_FILES = ["app/robots.ts", "app/robots.js", "src/app/robots.ts", "src/app/robots.js", "app/robots.txt", "src/app/robots.txt", "public/robots.txt"];
const SITEMAP_FILES = ["app/sitemap.ts", "app/sitemap.js", "src/app/sitemap.ts", "src/app/sitemap.js", "app/sitemap.xml", "src/app/sitemap.xml", "public/sitemap.xml"];
const DATABASE_LITERAL = /["'`][^"'`\n]*\.(?:db|sqlite\d?)["'`]/;

const DEPLOY_FILES = [
  ["vercel", ["vercel.json"]],
  ["netlify", ["netlify.toml"]],
  ["fly", ["fly.toml"]],
  ["render", ["render.yaml"]],
  ["railway", ["railway.json", "railway.toml"]],
  ["cloudflare", ["wrangler.toml"]],
];

const ROUTE_FILE = /^(?:src\/)?(app|pages)\/(?:(.*)\/)?([^/]+)\.(?:js|jsx|ts|tsx|mdx)$/;
const PRICING_NAMES = new Set(["pricing", "plans"]);

/**
 * The parts of the address a file serves as a page, or null when it is not a
 * page. Under app/ only page files are pages and "(group)" folders add nothing
 * to the address; under pages/ every file outside api/ is one.
 */
function pageRoute(rel) {
  const match = ROUTE_FILE.exec(rel);
  if (!match) return null;
  const [, router, folders, stem] = match;
  const parts = folders ? folders.split("/") : [];
  if (router === "app") {
    if (stem !== "page" || parts.some((part) => part.startsWith("_"))) return null;
    return parts.filter((part) => !/^\(.*\)$/.test(part));
  }
  if (parts[0] === "api" || stem.startsWith("_")) return null;
  return stem === "index" ? parts : [...parts, stem];
}

/** The first home page and the first pricing page among the route files. */
function findPages(files) {
  let landing = null;
  let pricing = null;
  for (const rel of files) {
    const route = pageRoute(rel);
    if (!route) continue;
    if (!route.length) landing ??= { provider: "landing", path: rel, line: null };
    if (route.some((part) => PRICING_NAMES.has(part.toLowerCase()))) {
      pricing ??= { provider: "pricing", path: rel, line: null };
    }
  }
  return { landing, pricing };
}

/**
 * @param {{files: string[], dirs: Set<string>}} listing
 * @param {(rel: string) => string | null} read
 * @param {{ignored?: (paths: string[]) => Set<string> | null}} [options] `ignored` answers which of these
 *   path names the repo's ignore rules cover (git check-ignore, run by the caller), or null if it cannot
 */
export function detect(listing, read, { ignored } = {}) {
  const files = new Set(listing.files);
  const hasFile = (rel) => files.has(rel);
  const exists = (rel) => files.has(rel) || listing.dirs.has(rel);

  // The two kinds of small file are read first, so the file cap cannot starve them.
  const pkg = readPackage(hasFile, read);
  const env = [];
  for (const file of ENV_EXAMPLES.filter(hasFile)) {
    const raw = read(file);
    if (raw === null) continue;
    for (const key of envKeys(raw)) {
      if (env.length < MAX_ENV_KEYS && !env.some((seen) => seen.name === key.name)) env.push({ ...key, path: file });
    }
  }
  const { found, sourceCount, envReads, browserSecretReads, serviceRoleInBrowser, previewAddresses, pages: seenPages, dataFolders, databaseLiteral } =
    searchSources(listing.files, read);
  const sql = readSupabaseSql(listing.files, read);

  /** The first listed dependency among `names`, as {provider, path, line}. */
  const dep = (provider, ...names) => {
    const name = names.find((candidate) => pkg.deps.has(candidate));
    return name ? { provider, path: "package.json", line: pkg.deps.get(name) } : null;
  };
  const code = (provider, signal) => (found.has(signal) ? { provider, ...found.get(signal) } : null);
  const file = (provider, ...names) => {
    const name = names.find(exists);
    return name ? { provider, path: name, line: null } : null;
  };

  const framework =
    dep("nextjs", "next") ??
    dep("expo", "expo", "react-native") ??
    dep("electron", "electron") ??
    dep("spa", "react", "vue", "svelte") ??
    (pkg.deps.size ? { provider: "node", path: "package.json", line: null } : null);

  const persistence =
    dep("supabase", "@supabase/supabase-js") ??
    dep("firebase", "firebase", "firebase-admin") ??
    dep("prisma", "prisma", "@prisma/client") ??
    dep("drizzle", "drizzle-orm") ??
    dep("turso", "@libsql/client") ??
    dep("sqlite", "better-sqlite3") ??
    dep("postgres", "pg", "postgres") ??
    dep("mongo", "mongoose", "mongodb");

  const auth =
    dep("clerk", "@clerk/nextjs", "@clerk/clerk-react", "@clerk/clerk-sdk-node") ??
    dep("authjs", "next-auth", "@auth/core", "@auth/nextjs") ??
    (pkg.deps.has("@supabase/supabase-js") ? code("supabase", "supabaseAuth") : null) ??
    (pkg.deps.has("firebase") ? code("firebase", "firebaseAuth") : null) ??
    code("custom", "customAuth");

  const payments =
    dep("stripe", "stripe", "@stripe/stripe-js") ??
    dep("paddle", "@paddle/paddle-js", "@paddle/paddle-node-sdk") ??
    dep("lemonsqueezy", "@lemonsqueezy/lemonsqueezy.js");
  const webhook =
    payments?.provider === "stripe"
      ? (found.get("stripeWebhook") ?? null)
      : payments?.provider === "paddle"
        ? (found.get("paddleWebhook") ?? null)
        : null;

  const analytics =
    dep("posthog", "posthog-js", "posthog-node") ??
    dep("vercel", "@vercel/analytics") ??
    dep("plausible", "plausible-tracker", "next-plausible") ??
    dep("ga4", "react-ga4", "react-ga");

  const email =
    dep("resend", "resend") ??
    dep("loops", "@loops/sdk", "loops") ??
    dep("customerio", "@customerio/cdp-analytics-node") ??
    dep("smtp/other", "postmark", "@sendgrid/mail", "nodemailer");

  let deploy = null;
  for (const [name, names] of DEPLOY_FILES) deploy ??= file(name, ...names);
  deploy ??= file("docker", "Dockerfile", "docker-compose.yml");
  deploy ??= dep("eas", "expo", "eas-cli");

  const kind = framework?.provider;
  const platform =
    kind === "expo"
      ? "mobile"
      : kind === "electron"
        ? "desktop"
        : kind === "nextjs" || kind === "spa" || deploy
          ? "web"
          : "unknown";

  const pages = findPages(listing.files);
  const landing = pages.landing ?? file("landing", "index.html");
  const pricing = pages.pricing ?? code("pricing", "pricing");

  const sensitive = [];
  const depNames = [...pkg.deps.keys()].join(" ");
  for (const [name, re] of Object.entries(SENSITIVE)) {
    if (re.test(depNames)) sensitive.push({ name, path: "package.json", line: null });
    else if (found.has(`sensitive:${name}`)) sensitive.push({ name, ...found.get(`sensitive:${name}`) });
  }

  // Each name once, an example file's place first, then the first place in code.
  const browserSecrets = [];
  for (const [name, at] of [...env.map((key) => [key.name, key]), ...browserSecretReads]) {
    if (BROWSER_SECRET.test(name) && !browserSecrets.some((seen) => seen.name === name)) {
      browserSecrets.push({ name, path: at.path, line: at.line });
    }
  }
  // Only when the example list is there and complete, or every name would look unlisted.
  const listed = new Set(env.map((key) => key.name));
  const unlistedEnv =
    env.length && env.length < MAX_ENV_KEYS
      ? [...envReads]
          .filter(([name]) => !listed.has(name) && !PLATFORM_ENV.test(name))
          .slice(0, MAX_PER_KIND)
          .map(([name, at]) => ({ name, ...at }))
      : [];

  // What the deletion code was seen to do; null where the check cannot tell.
  const deletion = found.get("deletion") ?? null;
  const signInDelete =
    auth?.provider === "supabase"
      ? ["Supabase auth.admin.deleteUser", found.has("supabaseUserDelete")]
      : auth?.provider === "firebase"
        ? ["Firebase deleteUser", found.has("anyUserDelete")]
        : auth?.provider === "clerk"
          ? ["Clerk users.deleteUser", found.has("clerkUserDelete")]
          : null;
  const cancel =
    payments?.provider === "stripe"
      ? ["Stripe subscriptions.cancel", found.has("stripeCancel")]
      : payments
        ? [`${payments.provider} cancelSubscription`, found.has("otherCancel")]
        : null;
  const fileRemoval = found.has("storageUse") ? ["remove from storage", found.has("storageRemove")] : null;
  const deletionCovers = deletion ? { signInDelete, cancel, fileRemoval } : null;

  // A web app's pages: each signal on its own. Only file names and places leave here.
  let pagesState = null;
  if (platform === "web") {
    const { openGraph, canonical, noindex } = seenPages;
    let { headers } = seenPages;
    const inHtml = hasFile("index.html") && (!openGraph || !canonical || !noindex) ? read("index.html") : null;
    const html = (re) => (inHtml !== null && re.test(inHtml) ? { path: "index.html", line: null } : null);
    if (!headers && hasFile("vercel.json")) headers = /"headers"\s*:/.test(read("vercel.json") ?? "") ? { path: "vercel.json", line: null } : null;
    pagesState = {
      openGraph: openGraph ?? html(/property=["']og:/i),
      canonical: canonical ?? html(/rel=["']canonical["']/i),
      noindex: noindex ?? (inHtml !== null && NOINDEX.test(inHtml) ? { path: "index.html", line: lineAt(inHtml, NOINDEX.exec(inHtml).index) } : null),
      robots: file("robots", ...ROBOTS_FILES),
      sitemap: file("sitemap", ...SITEMAP_FILES),
      headers,
    };
  }

  // The ignore file, for what the code keeps locally: env files, database files, data folders.
  const needsEnv = envReads.size > 0 || env.length > 0 || listing.files.some((rel) => keptOutKind(rel) === "an env file");
  const needsDatabase =
    ["sqlite", "turso"].includes(persistence?.provider) ||
    databaseLiteral !== null ||
    listing.files.some((rel) => keptOutKind(rel) === "a database file");
  let ignoreState = null;
  if (needsEnv || needsDatabase || dataFolders.size) {
    const probes = [
      ...(needsEnv ? [".env"] : []),
      ...(needsDatabase ? ["app.db", "app.sqlite"] : []),
      ...[...dataFolders.keys()].map((folder) => `${folder}/${PROBE}`),
    ];
    // A Set of the probes git ignores, or null when git could not answer here.
    const answer = typeof ignored === "function" ? ignored(probes) : null;
    const covers = (rel) => (answer ? answer.has(rel) : null);
    ignoreState = {
      checked: answer !== null,
      env: needsEnv ? covers(".env") : undefined,
      database: needsDatabase ? (answer ? covers("app.db") && covers("app.sqlite") : null) : undefined,
      folders: [...dataFolders].map(([folder, at]) => ({ folder, ...at, covered: covers(`${folder}/${PROBE}`) })),
    };
  }

  return {
    packageState: pkg.state,
    sourceCount,
    framework,
    platform,
    persistence,
    prismaSchema: file("prisma", "prisma/schema.prisma"),
    auth,
    payments,
    webhook,
    analytics,
    email,
    deploy,
    landing,
    pricing,
    deletion,
    deletionCovers,
    dataExport: found.get("dataExport") ?? null,
    sensitive,
    envKeys: env,
    browserSecrets,
    serviceRoleInBrowser,
    unlistedEnv,
    previewAddresses,
    sql,
    pages: pagesState,
    ignore: ignoreState,
  };
}
