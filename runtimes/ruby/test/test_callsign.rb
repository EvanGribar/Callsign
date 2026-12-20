# frozen_string_literal: true

require "minitest/autorun"
require "json"
require_relative "../lib/callsign"

class CallsignTest < Minitest::Test
  CODE = "APP-8F29C2A1"

  class OrderNotFound < StandardError; end

  def test_identify_returns_the_same_object
    e = OrderNotFound.new("gone")
    assert_same e, Callsign.identify(e, CODE)
    assert_equal CODE, Callsign.get_error_code(e)
    assert Callsign.identified?(e)
    assert_empty e.instance_variables
    refute_includes e.inspect, CODE
  end

  def test_raise_behaves_as_before
    error = assert_raises(OrderNotFound) { raise Callsign.identify(OrderNotFound.new("gone"), CODE) }
    assert_equal "gone", error.message
    assert_equal CODE, Callsign.get_error_code(error)
  end

  def test_rewritten_forms_raise_what_ruby_raised
    error = assert_raises(RuntimeError) { raise Callsign.identify(RuntimeError.new("plain"), CODE) }
    assert_equal "plain", error.message
  end

  def test_first_code_wins_and_nothing_is_invented
    e = Callsign.identify(RuntimeError.new("x"), CODE)
    Callsign.identify(e, "APP-00000000")
    assert_equal CODE, Callsign.get_error_code(e)
    assert_nil Callsign.get_error_code(RuntimeError.new)
    assert_equal "text", Callsign.identify("text", CODE)
    assert_nil Callsign.identify(nil, CODE)
  end

  def test_find_follows_cause
    inner = Callsign.identify(KeyError.new("k"), CODE)
    outer = assert_raises(ArgumentError) do
      begin
        raise inner
      rescue KeyError
        raise ArgumentError, "wrapped"
      end
    end
    assert_nil Callsign.get_error_code(outer)
    assert_equal CODE, Callsign.find_error_code(outer)
    assert_nil Callsign.find_error_code(StandardError.new)
  end

  def test_incident_ids
    assert_match(/\A[0-9A-HJKMNP-TV-Z]{20}\z/, Callsign.create_incident_id)
    assert_operator Callsign.create_incident_id(1), :<, Callsign.create_incident_id(1_000_000_000_000)
  end

  def test_problem_details
    body = Callsign.problem_details(Callsign.identify(StandardError.new("secret"), CODE), status: 404)
    assert_equal "Not Found", body["title"]
    assert_equal 404, body["status"]
    assert_equal CODE, body["code"]
    refute_includes body.to_json, "secret"
    plain = Callsign.problem_details(StandardError.new, status: 999)
    assert_equal 500, plain["status"]
    refute plain.key?("code")
  end

  def test_attributes
    assert_equal({ "callsign.code" => CODE }, Callsign.attributes(Callsign.identify(StandardError.new, CODE)))
    assert_equal({}, Callsign.attributes(StandardError.new))
  end

  def test_code_survives_garbage_collection
    code = +"APP-GC123456"
    e = OrderNotFound.new("gone")
    assert_same e, Callsign.identify(e, code)
    code.replace("APP-MUTATED0")

    3.times { GC.start }

    assert_equal "APP-GC123456", Callsign.get_error_code(e)
    assert Callsign.identified?(e)
    assert_equal "APP-GC123456", Callsign.find_error_code(e)
    assert_equal "APP-GC123456", Callsign.problem_details(e, status: 404)["code"]
    assert_equal({ "callsign.code" => "APP-GC123456" }, Callsign.attributes(e))
    assert_empty e.instance_variables
    refute_includes e.inspect, "APP-GC123456"

    # Duplicate identify after GC still keeps the original code.
    Callsign.identify(e, "APP-00000000")
    assert_equal "APP-GC123456", Callsign.get_error_code(e)
  end

  def test_frozen_exception_survives_garbage_collection
    e = OrderNotFound.new("frozen").freeze
    assert_same e, Callsign.identify(e, +"APP-FRZ99999")

    3.times { GC.start }

    assert_equal "APP-FRZ99999", Callsign.get_error_code(e)
    assert Callsign.identified?(e)
    assert_equal "APP-FRZ99999", Callsign.find_error_code(e)
    assert_empty e.instance_variables
    refute_includes e.inspect, "APP-FRZ99999"
  end

  def test_code_survives_gc_compaction
    dynamic_code = +"APP-"
    dynamic_code << "1234ABCD"
    e = OrderNotFound.new("gc")
    Callsign.identify(e, dynamic_code)
    dynamic_code << "-MUTATED"

    frozen_err = RuntimeError.new("x").freeze
    assert_same frozen_err, Callsign.identify(frozen_err, +"APP-FROZEN01")

    GC.start(full_mark: true, immediate_sweep: true)
    GC.compact if GC.respond_to?(:compact)
    GC.start(full_mark: true, immediate_sweep: true)

    assert_equal "APP-1234ABCD", Callsign.get_error_code(e)
    assert Callsign.get_error_code(e).frozen?
    assert_equal "APP-FROZEN01", Callsign.get_error_code(frozen_err)
    assert frozen_err.frozen?
    assert_empty frozen_err.instance_variables
  end

  def test_unreferenced_exceptions_are_reclaimed
    tracker = ObjectSpace::WeakMap.new
    create_transient_identified_exceptions(tracker, 50)

    3.times { GC.start(full_mark: true, immediate_sweep: true) }

    remaining = 0
    tracker.each_key { remaining += 1 }
    assert_operator remaining, :<, 50, "expected Callsign not to strongly retain exceptions"
  end

  private

  def create_transient_identified_exceptions(tracker, count)
    count.times do |i|
      err = RuntimeError.new("transient-#{i}")
      Callsign.identify(err, CODE)
      tracker[err] = true
    end
    nil
  end
end
