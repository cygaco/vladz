// The life of a job: planned -> running -> done or cancelled, and a done job
// can be undone. The table below is the whole rule.

export const STATES = Object.freeze({
  PLANNED: "planned",
  RUNNING: "running",
  DONE: "done",
  CANCELLED: "cancelled",
  UNDONE: "undone",
});

export const TRANSITIONS = Object.freeze({
  [STATES.PLANNED]: Object.freeze([STATES.RUNNING]),
  [STATES.RUNNING]: Object.freeze([STATES.DONE, STATES.CANCELLED]),
  [STATES.DONE]: Object.freeze([STATES.UNDONE]),
  [STATES.CANCELLED]: Object.freeze([]),
  [STATES.UNDONE]: Object.freeze([]),
});

/** Nothing can happen to the job any more. */
export function isTerminal(state) {
  return state === STATES.CANCELLED || state === STATES.UNDONE;
}

/** The job is part way through: neither finished nor cancelled. */
export function isOpen(state) {
  return state === STATES.PLANNED || state === STATES.RUNNING;
}

export function canTransition(from, to) {
  return Object.hasOwn(TRANSITIONS, from) && TRANSITIONS[from].includes(to);
}

export function assertTransition(from, to) {
  if (!canTransition(from, to)) throw new Error(`a job cannot go from "${from}" to "${to}"`);
}
