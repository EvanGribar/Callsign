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


if __name__ == "__main__":
    unittest.main()
