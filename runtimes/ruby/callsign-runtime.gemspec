# frozen_string_literal: true

Gem::Specification.new do |spec|
  spec.name = "callsign-runtime"
  spec.version = "0.7.0" # x-release-please-version
  spec.authors = ["Evan Gribar"]
  spec.summary = "Carry persistent Callsign error codes on Ruby exceptions."
  spec.homepage = "https://github.com/EvanGribar/Callsign"
  spec.license = "MIT"
  spec.required_ruby_version = ">= 2.7"
  spec.files = ["lib/callsign.rb"]
  spec.require_paths = ["lib"]
end
