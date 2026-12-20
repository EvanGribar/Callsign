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

  class LinkedError < StandardError
    attr_accessor :cause
  end

  def build_contract_node(node)
    err = LinkedError.new("err")
    err.cause = build_contract_node(node["cause"]) if node.key?("cause")
    Callsign.identify(err, node["code"]) if node.key?("code")
    err
  end

  def test_shared_runtime_contract_vectors
    path = File.expand_path("../../../spec/conformance/runtime-contract.json", __dir__)
    contract = JSON.parse(File.read(path))
    capabilities = { "cause-cycle" => true }

    contract["identifyCases"].each do |tc|
      err = RuntimeError.new(tc["id"])
      tc["steps"].each do |step|
        assert_same err, Callsign.identify(err, step["code"])
        assert_equal step["expectIdentified"], Callsign.identified?(err)
        if step["expectCode"].nil?
          assert_nil Callsign.get_error_code(err)
        else
          assert_equal step["expectCode"], Callsign.get_error_code(err)
        end
      end
    end

    executed = 0
    contract["findCases"].each do |tc|
      reqs = tc["requires"] || []
      next unless reqs.all? { |r| capabilities[r] }

      executed += 1
      expect_find = tc["expectFindCode"]
      case tc["kind"]
      when "node"
        err = build_contract_node(tc["node"])
        if tc["expectGetCode"].nil?
          assert_nil Callsign.get_error_code(err), tc["id"]
        else
          assert_equal tc["expectGetCode"], Callsign.get_error_code(err), tc["id"]
        end
        if expect_find.nil?
          assert_nil Callsign.find_error_code(err), tc["id"]
        else
          assert_equal expect_find, Callsign.find_error_code(err), tc["id"]
        end
      when "depth-chain"
        cur = Callsign.identify(LinkedError.new("leaf"), tc["leafCode"])
        tc["depth"].times do |i|
          nxt = LinkedError.new("wrap-#{i}")
          nxt.cause = cur
          cur = nxt
        end
        if expect_find.nil?
          assert_nil Callsign.find_error_code(cur), tc["id"]
        else
          assert_equal expect_find, Callsign.find_error_code(cur), tc["id"]
        end
      when "cycle"
        a = LinkedError.new("a")
        b = LinkedError.new("b")
        a.cause = b
        b.cause = a
        assert_nil Callsign.find_error_code(a), tc["id"]
      end
    end
    assert_operator executed, :>, 0
  end
end
