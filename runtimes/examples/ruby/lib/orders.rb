# frozen_string_literal: true

class OrderNotFound < StandardError; end

class Orders
  def load(id)
    raise ArgumentError, "order id must be positive" if id == 1
    raise OrderNotFound.new("order #{id} not found") if id == 2
    raise "order store closed" if id == 3
    raise OrderNotFound if id == 4

    "ok"
  end
end
