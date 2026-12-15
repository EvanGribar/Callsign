package com.example;

public class OrderNotFound extends RuntimeException {
  public OrderNotFound(String message) {
    super(message);
  }
}
