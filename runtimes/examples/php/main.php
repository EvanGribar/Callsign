<?php

declare(strict_types=1);

require getenv('CALLSIGN_PHP_RUNTIME');
require __DIR__ . '/src/Orders.php';

foreach ([1, 2] as $id) {
    try {
        (new App\Orders())->load($id);
    } catch (\Throwable $e) {
        echo 'CODE ' . \Callsign\find_error_code(new \RuntimeException('request failed', 0, $e)) . "\n";
    }
}
