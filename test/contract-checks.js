// Framework-agnostic checks shared by the offline contract tests
// (test/contracts.test.js, run under Vitest against mocks) and the optional
// live smoke script (scripts/live-smoke.mjs, run with plain Node against a
// real deployment). Keeping the same assertion logic in both places means
// "passes offline" and "passes live" are checking the same claim.
//
// Deliberately minimal: this is not a test framework, just two small
// predicates. Add to it only if a third caller needs the same check.

// Reports whether `text` contains any of `secrets`, without returning which
// one matched or where — callers (especially the live script) must be able
// to report failure without ever printing a secret value.
export function bodyContainsNoneOf(text, secrets) {
  const present = (secrets || []).filter((s) => typeof s === 'string' && s.length > 0 && text.includes(s));
  return { ok: present.length === 0, leakedCount: present.length };
}

// Shape check for a successful /diagnostics response body (already parsed
// JSON), independent of the actual counts, which differ between the mock
// and any real deployment.
export function isValidDiagnosticsShape(body) {
  return Boolean(
    body &&
      body.success === true &&
      typeof body.timestamp === 'string' &&
      body.d1 &&
      typeof body.d1.documents_count === 'number' &&
      body.vectorize &&
      (body.vectorize.documents_index_count === null || typeof body.vectorize.documents_index_count === 'number')
  );
}
