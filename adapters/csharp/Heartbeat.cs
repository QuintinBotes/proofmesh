namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// Calls <c>beat</c> every <c>period</c> on a thread of its own. A thread-pool timer's callback waits for a free pool thread, and binding
/// workers blocked on one lock keep the pool saturated long enough that the core took the adapter for dead (#922).
/// </summary>
public static class Heartbeat
{
    public static void Start(TimeSpan period, Action beat, CancellationToken stop = default) =>
        new Thread(() =>
        {
            // A beat that throws (stdout closed: the core is gone) ends the heartbeat, not the process; an unhandled exception here would.
            try { while (!stop.WaitHandle.WaitOne(period)) beat(); }
            catch (Exception) { }
        }) { IsBackground = true, Name = "heartbeat" }.Start();
}
