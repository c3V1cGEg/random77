/** A refusal of a knowledge operation, with a stable code for the agent and the UI. */
export class KnowledgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "KnowledgeError";
  }
}
