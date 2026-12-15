package com.example;

import java.util.Objects;

public class Orders {
  public String load(int id) {
    if (id == 1) throw new IllegalArgumentException("order id must be positive");
    if (id == 2) {
      throw new OrderNotFound("order " + id + " not found");
    }
    return Objects.toString(id);
  }
}
