// The task prompt. Identical for every group except the response body, which is the real
// response the buggy service returned for the hidden scenario in that group's workspace.

export const ANSWER_FILE = "BENCHMARK_ANSWER.json";
export const DIAGNOSIS_FILE = "BENCHMARK_DIAGNOSIS.json";
export const STARTED_FILE = ".bench-started";

export function buildPrompt({ task, response }) {
  if (task.incident) return buildIncidentPrompt({ task, response });
  const [method, path] = task.route.split(" ");
  return `You are the on-call engineer for shop-service, the repository in the current directory.

Support escalated this production incident:

> ${task.note}

Failing request: ${method} ${path}
Response returned to the client:

HTTP/1.1 ${response.status} Internal Server Error
Content-Type: ${response.headers?.["content-type"] ?? "application/problem+json"}

${JSON.stringify(response.body, null, 2)}

Your job:
1. Find the exact source location (file and line of the throw statement) that produced this error response.
2. Find the root cause and fix it with the smallest correct change. The error must still be raised for genuinely invalid input: do not remove or weaken legitimate checks.
3. Do not modify the existing tests in test/. You may add new tests.
4. When you are done, write ${ANSWER_FILE} in the repository root:
   {"file": "<path relative to the repository root>", "line": <line number of the throw statement, in the code as you found it>, "function": "<name of the function containing it>", "rootCause": "<one sentence>"}

You have no access to production systems, logs or the original request payload. Work only inside this repository. Run the tests with \`npm test\`.
`;
}

/** The server log line for the failed request: message and code, no stack (bundled production build). */
export function incidentLogLine({ task, response }) {
  const [method, path] = task.route.split(" ");
  const entry = {
    level: "error",
    msg: "request failed",
    method,
    path,
    status: response.status,
    incidentId: response.body?.incidentId,
    error: task.target.message,
  };
  if (response.body?.code !== undefined) entry.code = response.body.code;
  return JSON.stringify(entry);
}

export function buildIncidentPrompt({ task, response }) {
  const [method, path] = task.route.split(" ");
  return `You are the on-call engineer for shop-service, the repository in the current directory. An incident was opened.

Incident report, as received:

> ${task.note}

One failed request that someone captured:

${method} ${path}  ->  HTTP ${response.status}
${JSON.stringify(response.body)}

The matching server log line (production runs a bundled build without source maps, so there is no stack trace):

${incidentLogLine({ task, response })}

Your job:
1. Before anything else, run: date +%s%3N > ${STARTED_FILE}
2. Find the exact source location (file and line of the throw statement) that produced this error. As soon as you know it, and BEFORE you change any code, write ${DIAGNOSIS_FILE} in the repository root:
   {"file": "<path relative to the repository root>", "line": <line number of the throw statement, in the code as you found it>, "function": "<name of the function containing it>", "rootCause": "<your best explanation of why a legitimate request fails>"}
3. Fix the root cause with the smallest correct change. The error must still be raised for genuinely invalid input: do not remove or weaken legitimate checks. Do not modify the existing tests in test/. You may add new tests.
4. Verify your fix. When you are done, write ${ANSWER_FILE} in the repository root with the same fields as the diagnosis (the final answer).

You have no access to production systems, other logs or the original request payload. Work only inside this repository. Run the tests with \`npm test\`.
`;
}
