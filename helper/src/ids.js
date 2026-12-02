// Job and plan ids. They end up in file and branch names, so every id that
// comes from outside is checked against one strict pattern before it is used.

import { randomBytes, randomUUID } from "node:crypto";

const JOB_ID = /^job-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PLAN_ID = /^bo-[0-9a-f]{24}$/;

export function generateJobId() {
  return `job-${randomUUID()}`;
}

export function isJobId(value) {
  return typeof value === "string" && JOB_ID.test(value);
}

export function generatePlanId() {
  return `bo-${randomBytes(12).toString("hex")}`;
}

export function isPlanId(value) {
  return typeof value === "string" && PLAN_ID.test(value);
}
