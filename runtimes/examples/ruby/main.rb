# frozen_string_literal: true

require "callsign"
require_relative "lib/orders"

[1, 2, 3, 4].each do |id|
  begin
    begin
      Orders.new.load(id)
    rescue StandardError
      raise "request failed"
    end
  rescue StandardError => e
    puts "CODE #{Callsign.find_error_code(e)}"
  end
end
