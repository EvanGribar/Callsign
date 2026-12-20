using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using CallsignRuntime;
using Xunit;

public class CallsignTests
{
    private const string Code = "APP-8F29C2A1";

    private sealed class OrderNotFoundException : Exception
    {
        public OrderNotFoundException(string message) : base(message) { }
    }

    private sealed class Equalish : Exception
    {
        public override bool Equals(object obj) => true;
        public override int GetHashCode() => 1;
    }

    [Fact]
    public void IdentifyReturnsTheSameTypedObject()
    {
        var e = new OrderNotFoundException("gone");
        OrderNotFoundException same = Callsign.Identify(e, Code);
        Assert.Same(e, same);
        Assert.Equal(Code, Callsign.GetErrorCode(e));
        Assert.True(Callsign.IsIdentified(e));
        Assert.Empty(e.Data);
        Assert.DoesNotContain(Code, e.ToString());
    }

    [Fact]
    public void ThrowBehavesAsBefore()
    {
        var thrown = Assert.Throws<OrderNotFoundException>(new Action(() => throw Callsign.Identify(new OrderNotFoundException("gone"), Code)));
        Assert.Equal("gone", thrown.Message);
        Assert.Equal(Code, Callsign.GetErrorCode(thrown));
    }

    [Fact]
    public void FirstCodeWinsAndNothingIsInvented()
    {
        var e = Callsign.Identify(new InvalidOperationException("x"), Code);
        Callsign.Identify(e, "APP-00000000");
        Assert.Equal(Code, Callsign.GetErrorCode(e));
        Assert.Null(Callsign.GetErrorCode(new Exception()));
        Assert.Null(Callsign.GetErrorCode(null));
        Assert.Null(Callsign.Identify<Exception>(null, Code));
    }

    [Fact]
    public void IdentityNotEquality()
    {
        Callsign.Identify(new Equalish(), Code);
        Assert.Null(Callsign.GetErrorCode(new Equalish()));
    }

    [Fact]
    public async Task FindFollowsInnerAndAggregateExceptions()
    {
        var inner = Callsign.Identify(new InvalidOperationException("inner"), Code);
        var outer = new Exception("outer", inner);
        Assert.Null(Callsign.GetErrorCode(outer));
        Assert.Equal(Code, Callsign.FindErrorCode(outer));
        var task = Task.Run(new Action(() => throw inner));
        var aggregate = Assert.Throws<AggregateException>(() => task.Wait());
        Assert.Equal(Code, Callsign.FindErrorCode(aggregate));
        await Assert.ThrowsAsync<InvalidOperationException>(() => task);
    }

    [Fact]
    public void IncidentIds()
    {
        Assert.Matches(new Regex("^[0-9A-HJKMNP-TV-Z]{20}$"), Callsign.CreateIncidentId());
        Assert.True(string.CompareOrdinal(Callsign.CreateIncidentId(1), Callsign.CreateIncidentId(1_000_000_000_000)) < 0);
    }

    [Fact]
    public void ProblemDetailsAreSafe()
    {
        var body = Callsign.ProblemDetails(Callsign.Identify(new Exception("secret"), Code), 404);
        Assert.Equal("Not Found", body["title"]);
        Assert.Equal(404, body["status"]);
        Assert.Equal(Code, body["code"]);
        Assert.DoesNotContain("secret", string.Join(",", body.Values));
        var plain = Callsign.ProblemDetails(new Exception(), 999);
        Assert.Equal(500, plain["status"]);
        Assert.False(plain.ContainsKey("code"));
    }

    [Fact]
    public void Attributes()
    {
        Assert.Equal(Code, Callsign.Attributes(Callsign.Identify(new Exception(), Code))[Callsign.CodeAttribute]);
        Assert.Empty(Callsign.Attributes(new Exception()));
    }

    private static string FindContractPath()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir != null)
        {
            var candidate = Path.Combine(dir.FullName, "spec", "conformance", "runtime-contract.json");
            if (File.Exists(candidate)) return candidate;
            dir = dir.Parent;
        }
        throw new FileNotFoundException("Could not locate spec/conformance/runtime-contract.json");
    }

    private static Exception BuildContractNode(JsonElement node)
    {
        Exception err;
        if (node.TryGetProperty("children", out var childrenEl))
        {
            var list = new List<Exception>();
            foreach (var child in childrenEl.EnumerateArray()) list.Add(BuildContractNode(child));
            err = new AggregateException("agg", list);
        }
        else if (node.TryGetProperty("cause", out var causeEl))
        {
            err = new Exception("wrap", BuildContractNode(causeEl));
        }
        else
        {
            err = new Exception("err");
        }
        if (node.TryGetProperty("code", out var codeEl))
        {
            Callsign.Identify(err, codeEl.GetString());
        }
        return err;
    }

    [Fact]
    public void SharedRuntimeContractVectors()
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(FindContractPath()));
        var root = doc.RootElement;
        var capabilities = new HashSet<string> { "multi-error", "cause-cycle", "multi-error-cycle" };

        foreach (var tc in root.GetProperty("identifyCases").EnumerateArray())
        {
            var err = new InvalidOperationException(tc.GetProperty("id").GetString());
            foreach (var step in tc.GetProperty("steps").EnumerateArray())
            {
                var returned = Callsign.Identify(err, step.GetProperty("code").GetString());
                Assert.Same(err, returned);
                Assert.Equal(step.GetProperty("expectIdentified").GetBoolean(), Callsign.IsIdentified(err));
                Assert.Equal(step.GetProperty("expectCode").GetString(), Callsign.GetErrorCode(err));
            }
        }

        var executed = 0;
        var innerField = typeof(Exception).GetField("_innerException", BindingFlags.Instance | BindingFlags.NonPublic);
        foreach (var tc in root.GetProperty("findCases").EnumerateArray())
        {
            var supported = true;
            if (tc.TryGetProperty("requires", out var reqs))
            {
                foreach (var req in reqs.EnumerateArray())
                {
                    if (!capabilities.Contains(req.GetString()))
                    {
                        supported = false;
                        break;
                    }
                }
            }
            if (!supported) continue;
            executed++;

            var kind = tc.GetProperty("kind").GetString();
            var expectFind = tc.GetProperty("expectFindCode").GetString();
            if (kind == "node")
            {
                var err = BuildContractNode(tc.GetProperty("node"));
                Assert.Equal(tc.GetProperty("expectGetCode").GetString(), Callsign.GetErrorCode(err));
                Assert.Equal(expectFind, Callsign.FindErrorCode(err));
            }
            else if (kind == "depth-chain")
            {
                Exception cur = Callsign.Identify(new Exception("leaf"), tc.GetProperty("leafCode").GetString());
                var depth = tc.GetProperty("depth").GetInt32();
                for (var i = 0; i < depth; i++) cur = new Exception($"wrap-{i}", cur);
                Assert.Equal(expectFind, Callsign.FindErrorCode(cur));
            }
            else if (kind == "cycle")
            {
                var cycleType = tc.GetProperty("cycleType").GetString();
                if (cycleType == "cause")
                {
                    var a = new Exception("a");
                    var b = new Exception("b", a);
                    innerField?.SetValue(a, b);
                    Assert.Equal(expectFind, Callsign.FindErrorCode(a));
                }
                else
                {
                    var leaf = new Exception("leaf");
                    var agg = new AggregateException("cycle", leaf);
                    innerField?.SetValue(leaf, agg);
                    Assert.Equal(expectFind, Callsign.FindErrorCode(agg));
                }
            }
        }
        Assert.True(executed > 0);
    }
}
