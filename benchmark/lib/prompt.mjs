// The task prompt. Identical for every group except the response body, which is the real
// response the buggy service returned for the hidden scenario in that group's workspace.

export const ANSWER_FILE = "BENCHMARK_ANSWER.json";

export function buildPrompt({ task, response }) {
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
