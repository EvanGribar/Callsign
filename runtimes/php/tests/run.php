<?php

declare(strict_types=1);

require __DIR__ . '/../src/callsign.php';

use function Callsign\{attributes, create_incident_id, find_error_code, get_error_code, identify, is_identified, problem_details};

const CODE = 'APP-8F29C2A1';
$failures = 0;
function check(bool $ok, string $what): void
{
    global $failures;
    if (!$ok) {
        $failures++;
        fwrite(STDERR, "FAIL: $what\n");
    }
}

final class OrderNotFound extends RuntimeException {}

// identify returns the same object, and the throw is unchanged
$e = new OrderNotFound('gone');
check(identify($e, CODE) === $e, 'identify returns the same object');
check(get_error_code($e) === CODE && is_identified($e), 'code is readable');
check(!str_contains((string) $e, CODE) && $e->getMessage() === 'gone', 'message and string form unchanged');
try {
    throw \Callsign\identify(new OrderNotFound('gone'), CODE);
} catch (OrderNotFound $caught) {
    check(get_error_code($caught) === CODE, 'thrown exception keeps its code');
}

// first code wins, nothing invented
identify($e, 'APP-00000000');
check(get_error_code($e) === CODE, 'first code wins');
check(get_error_code(new RuntimeException()) === null, 'no invented code');
check(identify('text', CODE) === 'text' && identify(null, CODE) === null, 'non-exceptions pass through');

// previous chain
$outer = new RuntimeException('outer', 0, identify(new LogicException('inner'), CODE));
check(get_error_code($outer) === null && find_error_code($outer) === CODE, 'find follows getPrevious');
check(find_error_code(new RuntimeException('plain')) === null, 'plain chain has no code');

// incidents and problem details
check((bool) preg_match('/^[0-9A-HJKMNP-TV-Z]{20}$/', create_incident_id()), 'incident id format');
check(create_incident_id(1) < create_incident_id(1000000000000), 'incident ids sort by time');
$body = problem_details(identify(new RuntimeException('secret'), CODE), 404);
check($body['title'] === 'Not Found' && $body['status'] === 404 && $body['code'] === CODE, 'problem details');
check(!str_contains(json_encode($body), 'secret'), 'problem details never carry the message');
$plain = problem_details(new RuntimeException(), 999);
check($plain['status'] === 500 && !isset($plain['code']), 'plain problem');
check(attributes(identify(new RuntimeException(), CODE)) === ['callsign.code' => CODE] && attributes(new RuntimeException()) === [], 'attributes');

// weak: the map does not keep exceptions alive
$tmp = identify(new RuntimeException('tmp'), CODE);
$before = count(\Callsign\Codes::map());
unset($tmp);
gc_collect_cycles();
check(count(\Callsign\Codes::map()) === $before - 1, 'collected exceptions are forgotten');

if ($failures > 0) {
    exit(1);
}
echo "PHP runtime: all checks passed\n";
