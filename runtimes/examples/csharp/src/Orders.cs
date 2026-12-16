using System;

namespace Example
{
    public class OrderNotFoundException : Exception
    {
        public OrderNotFoundException(string message) : base(message) { }
    }

    public class Orders
    {
        public string Load(int id)
        {
            if (id == 1) throw new ArgumentException("order id must be positive");
            if (id == 2) throw new OrderNotFoundException($"order {id} not found");
            return id > 0 ? "ok" : throw new InvalidOperationException("negative order id");
        }
    }
}
