// Pauses Windows media sessions we observed as playing. Never starts playback we did not pause.
using System;
using System.Collections.Generic;
using Windows.Media.Control;

namespace VoiceDucking {
  public static class MediaPauseHost {
    static MediaPauseHost() { PlaybackSlot.Current = new MediaPause(); }
  }
  public sealed class MediaPause : IPlayback {
    readonly Dictionary<string, GlobalSystemMediaTransportControlsSession> held =
      new Dictionary<string, GlobalSystemMediaTransportControlsSession>();
    static T Result<T>(Windows.Foundation.IAsyncOperation<T> op, int ms) {
      var task = op.AsTask();
      if (!task.Wait(ms)) return default(T);
      return op.GetResults();
    }
    public string[] Hold() {
      var ids = new List<string>();
      try {
        var manager = Result(GlobalSystemMediaTransportControlsSessionManager.RequestAsync(), 700);
        if (manager == null) return ids.ToArray();
        foreach (var session in manager.GetSessions()) {
          if (ids.Count >= 8) break;
          try {
            var info = session.GetPlaybackInfo();
            if (info == null || info.PlaybackStatus != GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing)
              continue;
            var pause = session.TryPauseAsync();
            var task = pause.AsTask();
            if (!task.Wait(900)) {
              try { session.TryPlayAsync().AsTask().Wait(400); } catch { }
              continue;
            }
            if (!pause.GetResults()) continue;
            var id = Guid.NewGuid().ToString("D");
            held[id] = session;
            ids.Add(id);
          } catch { }
        }
      } catch { }
      return ids.ToArray();
    }
    public void Release(string[] ids) {
      if (ids == null) return;
      foreach (var id in ids) {
        GlobalSystemMediaTransportControlsSession session;
        if (!held.TryGetValue(id, out session)) continue;
        held.Remove(id);
        try {
          var info = session.GetPlaybackInfo();
          if (info == null || info.PlaybackStatus != GlobalSystemMediaTransportControlsSessionPlaybackStatus.Paused)
            continue;
          session.TryPlayAsync().AsTask().Wait(900);
        } catch { }
      }
    }
  }
}
