// `@koin-harness/workflow` ships untyped `.mjs`; declare only what this package imports.
declare module '@koin-harness/workflow/model' {
  /** Throws when the task file is invalid; otherwise returns the same object. */
  export function validateTask<Task>(task: Task): Task;
}
