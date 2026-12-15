<?php

declare(strict_types=1);

namespace App;

class OrderNotFound extends \RuntimeException {}

#[\Attribute]
class Orders
{
    public function load(int $id): string
    {
        if ($id === 1) {
            throw new \InvalidArgumentException('order id must be positive');
        }
        if ($id === 2) {
            throw new OrderNotFound("order $id not found");
        }
        return 'ok';
    }
}
