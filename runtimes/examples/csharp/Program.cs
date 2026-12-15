using System;
using CallsignRuntime;
using Example;

foreach (var id in new[] { 1, 2, -1 })
{
    try
    {
        new Orders().Load(id);
    }
    catch (Exception e)
    {
        Console.WriteLine("CODE " + Callsign.FindErrorCode(new Exception("request failed", e)));
    }
}
