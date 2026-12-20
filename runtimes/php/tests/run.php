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

// shared runtime conformance vectors
$contractPath = __DIR__ . '/../../../spec/conformance/runtime-contract.json';
$contract = json_decode(file_get_contents($contractPath), true, 512, JSON_THROW_ON_ERROR);
$capabilities = ['cause-cycle' => true];

foreach ($contract['identifyCases'] as $tc) {
    $err = new RuntimeException($tc['id']);
    foreach ($tc['steps'] as $step) {
        check(identify($err, $step['code']) === $err, "contract identify {$tc['id']} returns same");
        check(is_identified($err) === $step['expectIdentified'], "contract identify {$tc['id']} is_identified");
        check(get_error_code($err) === $step['expectCode'], "contract identify {$tc['id']} get_error_code");
    }
}

$buildNode = function (array $node) use (&$buildNode): RuntimeException {
    $cause = isset($node['cause']) ? $buildNode($node['cause']) : null;
    $err = new RuntimeException('err', 0, $cause);
    if (array_key_exists('code', $node)) {
        identify($err, $node['code']);
    }
    return $err;
};

$executed = 0;
foreach ($contract['findCases'] as $tc) {
    $supported = true;
    foreach ($tc['requires'] ?? [] as $req) {
        if (!isset($capabilities[$req])) {
            $supported = false;
            break;
        }
    }
    if (!$supported) {
        continue;
    }
    $executed++;
    $kind = $tc['kind'];
    if ($kind === 'node') {
        $err = $buildNode($tc['node']);
        check(get_error_code($err) === ($tc['expectGetCode'] ?? null), "contract find {$tc['id']} get_error_code");
        check(find_error_code($err) === $tc['expectFindCode'], "contract find {$tc['id']} find_error_code");
    } elseif ($kind === 'depth-chain') {
        $cur = identify(new RuntimeException('leaf'), $tc['leafCode']);
        for ($i = 0; $i < $tc['depth']; $i++) {
            $cur = new RuntimeException("wrap-$i", 0, $cur);
        }
        check(find_error_code($cur) === $tc['expectFindCode'], "contract find {$tc['id']} depth-chain");
    } elseif ($kind === 'cycle') {
        $a = new RuntimeException('a');
        $b = new RuntimeException('b', 0, $a);
        $prev = new ReflectionProperty(Exception::class, 'previous');
        $prev->setValue($a, $b);
        check(find_error_code($a) === $tc['expectFindCode'], "contract find {$tc['id']} cycle");
    }
}
check($executed > 0, 'at least one conformance findCase ran');

if ($failures > 0) {
    exit(1);
}
echo "PHP runtime: all checks passed\n";
