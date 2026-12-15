using System;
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
}
