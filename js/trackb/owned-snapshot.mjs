// SPDX-License-Identifier: MIT
// Private handoff between the synchronous linked memo and snapshot importer.
// The memo creates the full input copy before any output can alias it.
export const compileOwnedSnapshot = Symbol('compileOwnedSnapshot');
