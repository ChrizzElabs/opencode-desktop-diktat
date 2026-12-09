// Pure lease/state logic. No COM, recording, network or filesystem access.
using System;
using System.Collections.Generic;
using System.Linq;

namespace VoiceDucking {
  public sealed class Levels {
    public float Volume; public bool Muted; public long Revision;
    public Levels(float volume, bool muted, long revision) { Volume=volume; Muted=muted; Revision=revision; }
  }
  public interface IEndpoint : IDisposable {
    string Id { get; }
    Levels Read();
    bool SetIfUnchanged(Levels expected, float volume);
    bool SetMuteIfUnchanged(Levels expected, bool muted);
  }
  public interface IOutput { IList<IEndpoint> Defaults(); }
  public interface IPlayback {
    string[] Hold();
    void Release(string[] ids);
  }
  public static class PlaybackSlot {
    public static IPlayback Current;
  }
  public sealed class Lease { public long Expires, HardEnd; }
  public sealed class Saved {
    public IEndpoint Endpoint; public Levels Before, Applied; public bool Wrote;
  }
  public sealed class Ducker {
    readonly IOutput output;
    readonly Dictionary<string,Lease> leases = new Dictionary<string,Lease>();
    readonly Dictionary<string,long> closed = new Dictionary<string,long>();
    readonly List<Saved> saved = new List<Saved>();
    string[] deviceIds = new string[0];
    string[] paused;
    long retryEnd;
    public IPlayback Playback;
    public string Fault { get; private set; }
    public int Count { get { return leases.Count; } }
    public bool RestorePending { get { return saved.Count != 0 && leases.Count == 0; } }
    public Ducker(IOutput output) { this.output=output; }
    static bool Same(Levels a, Levels b) {
      return a.Revision==b.Revision && a.Muted==b.Muted && Math.Abs(a.Volume-b.Volume)<0.00001f;
    }
    static void Valid(Levels a) {
      if (float.IsNaN(a.Volume) || float.IsInfinity(a.Volume) || a.Volume<0 || a.Volume>1)
        throw new InvalidOperationException("output_state_invalid");
    }
    void ResumePlayback() {
      if (Playback == null || paused == null) return;
      var ids = paused; paused = null;
      try { Playback.Release(ids); } catch { }
    }
    public void Acquire(string token, long now) {
      Tick(now);
      if (closed.ContainsKey(token)) throw new InvalidOperationException("lease_closed");
      if (RestorePending) throw new InvalidOperationException("restore_pending");
      if (leases.ContainsKey(token)) { Beat(token,now); return; }
      if (leases.Count>=16 || closed.Count>=2048) throw new InvalidOperationException("lease_capacity");
      if (leases.Count==0) {
        Fault=null;
        var endpoints=output.Defaults();
        if (endpoints.Count==0) throw new InvalidOperationException("output_unavailable");
        deviceIds=endpoints.Select(e=>e.Id).OrderBy(x=>x).ToArray();
        try {
          foreach(var e in endpoints) {
            var before=e.Read(); Valid(before);
            var s=new Saved { Endpoint=e, Before=before, Applied=before, Wrote=false };
            saved.Add(s);
            // Never unmute and never move the volume slider. Only mute a live output.
            if (!before.Muted) {
              s.Applied=new Levels(before.Volume,true,before.Revision);
              s.Wrote=true;
              if (!e.SetMuteIfUnchanged(before,true)) throw new InvalidOperationException("user_override");
              var after=e.Read(); Valid(after);
              if (after.Revision!=before.Revision || !after.Muted || Math.Abs(after.Volume-before.Volume)>0.00001f)
                throw new InvalidOperationException("user_override");
              s.Applied=after;
            }
          }
        } catch {
          closed[token]=now+650000;
          retryEnd=now+5000; Restore(now); throw;
        }
        if (Playback != null && paused == null) {
          try { paused = Playback.Hold() ?? new string[0]; }
          catch { paused = new string[0]; }
        }
      }
      leases[token]=new Lease { Expires=now+5000, HardEnd=now+600000 };
    }
    public void Beat(string token, long now) {
      Tick(now);
      Lease lease;
      if (!leases.TryGetValue(token,out lease)) throw new InvalidOperationException(Fault ?? "lease_expired");
      lease.Expires=Math.Min(now+5000,lease.HardEnd);
    }
    public void Release(string token, long now) {
      leases.Remove(token); closed[token]=now+650000;
      if (leases.Count==0) { retryEnd=now+5000; Restore(now); ResumePlayback(); }
      if (RestorePending) throw new InvalidOperationException("restore_pending");
    }
    public void Close(long now, string reason) {
      foreach(var token in leases.Keys.ToArray()) closed[token]=now+650000;
      leases.Clear(); Fault=reason; retryEnd=now+5000; Restore(now); ResumePlayback();
    }
    static Levels ReadDuringLease(IEndpoint endpoint) {
      for (int attempt=0; ; attempt++) {
        try { return endpoint.Read(); }
        catch (InvalidOperationException e) {
          if (e.Message!="output_race" || attempt>=2) throw;
        }
      }
    }
    public void Tick(long now) {
      foreach(var t in closed.Where(p=>p.Value<now).Select(p=>p.Key).ToArray()) closed.Remove(t);
      foreach(var t in leases.Where(p=>p.Value.Expires<=now || p.Value.HardEnd<=now).Select(p=>p.Key).ToArray()) {
        leases.Remove(t); closed[t]=now+650000;
      }
      if (leases.Count>0) {
        try {
          var ids=output.Defaults().Select(e=>e.Id).OrderBy(x=>x).ToArray();
          if (!deviceIds.SequenceEqual(ids)) { Close(now,"output_device_changed"); return; }
          foreach(var s in saved) {
            var current=ReadDuringLease(s.Endpoint); Valid(current);
            if (!Same(current,s.Applied)) {
              // A volume nudge must not trap our mute. An external unmute wins.
              if (s.Wrote && !s.Before.Muted && s.Applied.Muted && current.Muted)
                s.Applied=new Levels(current.Volume,true,current.Revision);
              else { s.Wrote=false; s.Applied=current; }
            }
          }
        } catch (InvalidOperationException e) {
          if (e.Message!="output_race") { Close(now,"output_lost"); return; }
          Close(now,"output_race");
          if (!RestorePending) Fault="output_race";
          return;
        } catch { Close(now,"output_lost"); return; }
      } else if (saved.Count>0) {
        if (retryEnd==0) retryEnd=now+5000;
        Restore(now);
        ResumePlayback();
      } else ResumePlayback();
    }
    void Restore(long now) {
      if (retryEnd!=0 && now>retryEnd && Fault=="restore_failed") return;
      foreach(var s in saved.ToArray()) {
        try {
          if (s.Wrote && !s.Before.Muted) {
            var current=s.Endpoint.Read();
            if (current.Muted) {
              if (!s.Endpoint.SetMuteIfUnchanged(current,false)) {
                var latest=s.Endpoint.Read();
                // A concurrent slider change does not transfer ownership of our mute.
                if (latest.Muted && Math.Abs(latest.Volume-current.Volume)>0.00001f)
                  throw new InvalidOperationException("restore_race");
                Fault="user_override";
              }
              else if (s.Endpoint.Read().Muted) throw new InvalidOperationException("restore_unconfirmed");
            } else Fault="user_override";
          }
          saved.Remove(s);
        } catch { Fault="restore_pending"; }
      }
      if (saved.Count==0) { retryEnd=0; deviceIds=new string[0]; }
      else if (now>=retryEnd) Fault="restore_failed";
    }
  }
}
