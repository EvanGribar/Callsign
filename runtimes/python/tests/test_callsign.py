import asyncio
import json
import pickle
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from callsign import (  # noqa: E402
    CODE_ATTRIBUTE,
    create_incident_id,
    error_attributes,
    find_error_code,
    get_error_code,
    identify,
    is_identified,
    problem_details,
)

CODE = "APP-8F29C2A1"


class NotFound(Exception):
    pass


class Weird(Exception):
    def __eq__(self, other):
        return True

    def __hash__(self):
        return 1


class IdentifyTest(unittest.TestCase):
    def test_returns_same_object_and_reads_code(self):
        err = ValueError("boom")
        self.assertIs(identify(err, CODE), err)
        self.assertEqual(get_error_code(err), CODE)
        self.assertTrue(is_identified(err))

    def test_raise_behaves_as_before(self):
        with self.assertRaises(NotFound) as ctx:
            raise identify(NotFound("gone"), CODE)
        self.assertEqual(str(ctx.exception), "gone")
        self.assertEqual(ctx.exception.args, ("gone",))
        self.assertEqual(get_error_code(ctx.exception), CODE)

    def test_does_not_change_the_error(self):
        err = identify(NotFound("gone"), CODE)
        self.assertEqual(repr(err), "NotFound('gone')")
        self.assertEqual(str(err), "gone")
        self.assertEqual(err.args, ("gone",))
        self.assertNotIn(CODE, json.dumps({"args": err.args}))

    def test_survives_pickling(self):
        copy = pickle.loads(pickle.dumps(identify(NotFound("gone"), CODE)))
        self.assertEqual(get_error_code(copy), CODE)
        self.assertEqual(copy.args, ("gone",))

    def test_inherited_or_computed_values_do_not_count(self):
        class Sneaky(Exception):
            __callsign_code__ = CODE

            def __getattr__(self, name):
                return CODE

        self.assertIsNone(get_error_code(Sneaky()))
        self.assertIsNone(get_error_code(object()))

    def test_first_code_wins(self):
        err = identify(ValueError("x"), CODE)
        identify(err, "APP-00000000")
        self.assertEqual(get_error_code(err), CODE)

    def test_never_raises_and_never_invents(self):
        self.assertIsNone(identify(None, CODE))
        self.assertEqual(identify("text", CODE), "text")
        self.assertEqual(identify(42, CODE), 42)
        self.assertIsNone(get_error_code(ValueError("x")))
        self.assertIsNone(get_error_code(None))
        self.assertIsNone(find_error_code(object()))

    def test_identity_not_equality(self):
        a, b = Weird("a"), Weird("b")
        identify(a, CODE)
        self.assertIsNone(get_error_code(b))

    def test_find_follows_cause_and_context(self):
        inner = identify(KeyError("k"), CODE)
        try:
            try:
                raise inner
            except KeyError as e:
                raise RuntimeError("wrapped") from e
        except RuntimeError as outer:
            self.assertIsNone(get_error_code(outer))
            self.assertEqual(find_error_code(outer), CODE)
        try:
            try:
                raise inner
            except KeyError:
                raise RuntimeError("during handling")
        except RuntimeError as outer:
            self.assertEqual(find_error_code(outer), CODE)

    def test_find_respects_suppressed_context_and_cycles(self):
        inner = identify(KeyError("k"), CODE)
        try:
            try:
                raise inner
            except KeyError:
                raise RuntimeError("hidden") from None
        except RuntimeError as outer:
            self.assertIsNone(find_error_code(outer))
        a, b = ValueError("a"), ValueError("b")
        a.__cause__, b.__cause__ = b, a
        self.assertIsNone(find_error_code(a))

    @unittest.skipIf(sys.version_info < (3, 11), "ExceptionGroup requires Python 3.11+")
    def test_find_follows_exception_groups(self):
        inner = identify(ValueError("boom"), CODE)
        group = ExceptionGroup("eg", [KeyError("plain"), inner])
        self.assertIsNone(get_error_code(group))
        self.assertEqual(find_error_code(group), CODE)
        self.assertEqual(error_attributes(group), {CODE_ATTRIBUTE: CODE})
        body = problem_details(group, status=500, incident_id="01KC9Z3Q5RA8M2T4V6W7")
        self.assertEqual(body["code"], CODE)

        base_group = BaseExceptionGroup("beg", [KeyboardInterrupt(), inner])
        self.assertEqual(find_error_code(base_group), CODE)

    @unittest.skipIf(sys.version_info < (3, 11), "ExceptionGroup requires Python 3.11+")
    def test_find_follows_nested_exception_groups_and_task_group(self):
        deep = identify(RuntimeError("deep"), CODE)
        nested = ExceptionGroup("outer", [ExceptionGroup("inner", [deep])])
        self.assertEqual(find_error_code(nested), CODE)
        self.assertEqual(error_attributes(nested), {CODE_ATTRIBUTE: CODE})
        self.assertEqual(problem_details(nested)["code"], CODE)

        async def run_task_group():
            async def failing_task():
                raise identify(ValueError("task failed"), CODE)

            async with asyncio.TaskGroup() as tg:
                tg.create_task(failing_task())

        with self.assertRaises(ExceptionGroup) as ctx:
            asyncio.run(run_task_group())
        tg_error = ctx.exception
        self.assertEqual(find_error_code(tg_error), CODE)
        self.assertEqual(error_attributes(tg_error), {CODE_ATTRIBUTE: CODE})
        self.assertEqual(problem_details(tg_error)["code"], CODE)

    @unittest.skipIf(sys.version_info < (3, 11), "ExceptionGroup requires Python 3.11+")
    def test_find_exception_group_precedence_depth_and_cycles(self):
        outer_code = "APP-11111111"
        first_code = "APP-22222222"
        second_code = "APP-33333333"

        # Outer code takes precedence over inner sub-exception codes.
        outer = identify(
            ExceptionGroup("outer", [identify(ValueError("inner"), first_code)]),
            outer_code,
        )
        self.assertEqual(find_error_code(outer), outer_code)

        # Breadth-first left-to-right order: shallower match wins over deeper match.
        bfs_group = ExceptionGroup(
            "root",
            [
                ExceptionGroup("deeper", [identify(ValueError("deep"), first_code)]),
                identify(ValueError("shallow"), second_code),
            ],
        )
        self.assertEqual(find_error_code(bfs_group), second_code)

        # Deterministic left-to-right order at the same depth.
        same_depth = ExceptionGroup(
            "same",
            [
                identify(ValueError("first"), first_code),
                identify(ValueError("second"), second_code),
            ],
        )
        self.assertEqual(find_error_code(same_depth), first_code)

        # max_depth limits traversal into nested groups.
        nested = ExceptionGroup("outer", [ExceptionGroup("inner", [identify(ValueError("v"), CODE)])])
        self.assertIsNone(find_error_code(nested, max_depth=0))
        self.assertIsNone(find_error_code(nested, max_depth=1))
        self.assertEqual(find_error_code(nested, max_depth=2), CODE)

        # Cycles through .exceptions and __cause__ terminate safely.
        leaf = ValueError("leaf")
        cyclic_group = ExceptionGroup("cycle", [leaf])
        leaf.__cause__ = cyclic_group
        self.assertIsNone(find_error_code(cyclic_group))

    def test_find_handles_broken_exceptions_property(self):
        class BrokenGroup(Exception):
            @property
            def exceptions(self):
                raise RuntimeError("broken exceptions property")

        self.assertIsNone(find_error_code(BrokenGroup("broken")))

        # A broken .exceptions property must not prevent finding a code on __cause__.
        cause = identify(ValueError("root cause"), CODE)
        err = BrokenGroup("wrapper")
        err.__cause__ = cause
        self.assertEqual(find_error_code(err), CODE)

        # Non-tuple or non-BaseException entries in .exceptions are ignored safely.
        class WeirdGroup(Exception):
            exceptions = ("not an exception", 123, None)

        self.assertIsNone(find_error_code(WeirdGroup("weird")))


class HelpersTest(unittest.TestCase):
    def test_incident_id(self):
        iid = create_incident_id()
        self.assertRegex(iid, r"^[0-9A-HJKMNP-TV-Z]{20}$")
        self.assertLess(create_incident_id(1), create_incident_id(10**12))
        self.assertEqual(create_incident_id(0)[:10], "0000000000")

    def test_problem_details(self):
        err = identify(ValueError("secret detail"), CODE)
        body = problem_details(err, status=404, incident_id="01KC9Z3Q5RA8M2T4V6W7")
        self.assertEqual(body, {"type": "about:blank", "title": "Not Found", "status": 404, "code": CODE, "incidentId": "01KC9Z3Q5RA8M2T4V6W7"})
        self.assertNotIn("secret", json.dumps(body))
        plain = problem_details(ValueError("x"), status=999, incident_id=False, extensions={"code": "forged"})
        self.assertEqual(plain, {"type": "about:blank", "title": "Internal Server Error", "status": 500})

    def test_error_attributes(self):
        self.assertEqual(error_attributes(identify(ValueError(), CODE)), {CODE_ATTRIBUTE: CODE})
        self.assertEqual(error_attributes(ValueError()), {})


class ConformanceTest(unittest.TestCase):
    def test_problem_details_matches_spec_shape(self):
        body = problem_details(identify(ValueError(), CODE))
        self.assertRegex(body["code"], r"^[A-Z][A-Z0-9]{1,9}-[0-9A-F]{8}$")
        self.assertTrue(re.match(r"^[0-9A-HJKMNP-TV-Z]{20}$", body["incidentId"]))

    def test_empty_stored_code_is_ignored_and_does_not_block(self):
        inner = identify(ValueError("inner"), "APP-11111111")
        outer = RuntimeError("outer")
        outer.__cause__ = inner
        outer.__callsign_code__ = ""
        self.assertFalse(is_identified(outer))
        self.assertIsNone(get_error_code(outer))
        self.assertEqual(find_error_code(outer), "APP-11111111")
        identify(outer, "APP-22222222")
        self.assertEqual(get_error_code(outer), "APP-22222222")

    def test_shared_runtime_contract_vectors(self):
        contract_path = Path(__file__).resolve().parents[3] / "spec" / "conformance" / "runtime-contract.json"
        contract = json.loads(contract_path.read_text(encoding="utf-8"))
        capabilities = {"cause-cycle"}
        if sys.version_info >= (3, 11):
            capabilities.update({"multi-error", "cause-and-children", "multi-error-cycle"})

        for tc in contract["identifyCases"]:
            with self.subTest(identify_case=tc["id"]):
                err = ValueError(tc["id"])
                for step in tc["steps"]:
                    self.assertIs(identify(err, step["code"]), err)
                    self.assertEqual(is_identified(err), step["expectIdentified"])
                    self.assertEqual(get_error_code(err), step["expectCode"])

        def build_node(spec):
            if "children" in spec:
                err = ExceptionGroup("group", [build_node(c) for c in spec["children"]])
            else:
                err = ValueError("err")
            if "cause" in spec:
                err.__cause__ = build_node(spec["cause"])
            if "code" in spec:
                identify(err, spec["code"])
            return err

        executed = 0
        for tc in contract["findCases"]:
            if not set(tc.get("requires", [])).issubset(capabilities):
                continue
            executed += 1
            with self.subTest(find_case=tc["id"]):
                kind = tc["kind"]
                if kind == "node":
                    err = build_node(tc["node"])
                    self.assertEqual(get_error_code(err), tc.get("expectGetCode"))
                    self.assertEqual(find_error_code(err), tc["expectFindCode"])
                elif kind == "depth-chain":
                    cur = identify(ValueError("leaf"), tc["leafCode"])
                    for i in range(tc["depth"]):
                        nxt = RuntimeError(f"wrap-{i}")
                        nxt.__cause__ = cur
                        cur = nxt
                    self.assertEqual(find_error_code(cur), tc["expectFindCode"])
                elif kind == "cycle":
                    if tc["cycleType"] == "cause":
                        a, b = ValueError("a"), ValueError("b")
                        a.__cause__, b.__cause__ = b, a
                        self.assertEqual(find_error_code(a), tc["expectFindCode"])
                    else:
                        leaf = ValueError("leaf")
                        group = ExceptionGroup("cycle", [leaf])
                        leaf.__cause__ = group
                        self.assertEqual(find_error_code(group), tc["expectFindCode"])
        self.assertGreater(executed, 0)


if __name__ == "__main__":
    unittest.main()
