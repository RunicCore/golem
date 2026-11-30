// #region browser-translator
import { setIssueTranslator, type IssueTranslate } from '@exprtlabs/golem/errors';

declare const i18next: { readonly t: IssueTranslate };

export function installBrowserTranslator(): void {
  setIssueTranslator((key, options) => i18next.t(key, options));
}
// #endregion browser-translator

// #region server-translator
import { LibError, translateIssues, type Issue } from '@exprtlabs/golem/errors';
import { parse } from '@exprtlabs/golem/serde';
import { TaskInput } from './task-input.model.js';

export function parseTaskForRequest(
  body: string,
  request: { readonly t: IssueTranslate },
): { readonly ok: true; readonly value: TaskInput } | { readonly ok: false; readonly issues: readonly Issue[] } {
  try {
    return { ok: true, value: parse<TaskInput>(body, { failFast: false }) };
  } catch (error) {
    if (error instanceof LibError && error.causedByInput) {
      return { ok: false, issues: translateIssues(error.issues, request.t) };
    }
    throw error;
  }
}
// #endregion server-translator
