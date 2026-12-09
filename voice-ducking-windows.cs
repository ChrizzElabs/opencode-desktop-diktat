// Windows Core Audio render endpoints only. No capture APIs or communications-policy writes.
using System;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

namespace VoiceDucking {
  [ComImport,Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class EnumeratorObject { }
  [ComImport,Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(int flow,int mask,out IntPtr devices);
    [PreserveSig] int GetDefaultAudioEndpoint(int flow,int role,out IDevice device);
    [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id,out IDevice device);
    [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr callback);
    [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr callback);
  }
  [ComImport,Guid("D666063F-1587-4E43-81F1-B948E807363F"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IDevice {
    [PreserveSig] int Activate(ref Guid iid,int clsctx,IntPtr parameters,[MarshalAs(UnmanagedType.IUnknown)] out object instance);
    [PreserveSig] int OpenPropertyStore(int mode,out IntPtr store);
    [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
    [PreserveSig] int GetState(out int state);
  }
  [Guid("657804FA-D6AD-4496-8A60-352752AF4F89"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IVolumeCallback { [PreserveSig] int OnNotify(IntPtr data); }
  [ComImport,Guid("5CDF2C82-841E-4546-9722-0CF74078229A"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IVolume {
    [PreserveSig] int RegisterControlChangeNotify(IVolumeCallback callback);
    [PreserveSig] int UnregisterControlChangeNotify(IVolumeCallback callback);
    [PreserveSig] int GetChannelCount(out uint count);
    [PreserveSig] int SetMasterVolumeLevel(float level,ref Guid context);
    [PreserveSig] int SetMasterVolumeLevelScalar(float level,ref Guid context);
    [PreserveSig] int GetMasterVolumeLevel(out float level);
    [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
    [PreserveSig] int SetChannelVolumeLevel(uint channel,float level,ref Guid context);
    [PreserveSig] int SetChannelVolumeLevelScalar(uint channel,float level,ref Guid context);
    [PreserveSig] int GetChannelVolumeLevel(uint channel,out float level);
    [PreserveSig] int GetChannelVolumeLevelScalar(uint channel,out float level);
    [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute,ref Guid context);
    [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
    [PreserveSig] int GetVolumeStepInfo(out uint step,out uint count);
    [PreserveSig] int VolumeStepUp(ref Guid context);
    [PreserveSig] int VolumeStepDown(ref Guid context);
    [PreserveSig] int QueryHardwareSupport(out uint mask);
    [PreserveSig] int GetVolumeRange(out float min,out float max,out float increment);
  }
  [StructLayout(LayoutKind.Sequential)] struct Notice {
    public Guid Context; public int Muted; public float Volume; public uint Channels;
  }
  [ComVisible(true),ClassInterface(ClassInterfaceType.None)]
  public sealed class NativeEndpoint : IEndpoint, IVolumeCallback {
    readonly IVolume volume; Guid context=Guid.NewGuid(); long revision;
    public string Id { get; private set; }
    internal NativeEndpoint(IDevice device,string id) {
      Id=id; object instance; var iid=typeof(IVolume).GUID;
      Marshal.ThrowExceptionForHR(device.Activate(ref iid,23,IntPtr.Zero,out instance));
      volume=(IVolume)instance;
      Marshal.ThrowExceptionForHR(volume.RegisterControlChangeNotify(this));
    }
    public int OnNotify(IntPtr data) {
      try { if (((Notice)Marshal.PtrToStructure(data,typeof(Notice))).Context!=context) Interlocked.Increment(ref revision); }
      catch { Interlocked.Increment(ref revision); }
      return 0;
    }
    public Levels Read() {
      var before=Interlocked.Read(ref revision); float v; bool m;
      Marshal.ThrowExceptionForHR(volume.GetMasterVolumeLevelScalar(out v));
      Marshal.ThrowExceptionForHR(volume.GetMute(out m));
      if(before!=Interlocked.Read(ref revision)) throw new InvalidOperationException("output_race");
      return new Levels(v,m,before);
    }
    public bool SetIfUnchanged(Levels expected,float wanted) {
      var current=Read();
      if(current.Revision!=expected.Revision || current.Muted!=expected.Muted || Math.Abs(current.Volume-expected.Volume)>0.00001f) return false;
      // Core Audio has no atomic compare-and-set. A remaining cross-process race is documented.
      Marshal.ThrowExceptionForHR(volume.SetMasterVolumeLevelScalar(wanted,ref context));
      return true;
    }
    public bool SetMuteIfUnchanged(Levels expected,bool muted) {
      var current=Read();
      if(current.Revision!=expected.Revision || current.Muted!=expected.Muted || Math.Abs(current.Volume-expected.Volume)>0.00001f) return false;
      Marshal.ThrowExceptionForHR(volume.SetMute(muted,ref context));
      return true;
    }
    public void Dispose() {
      try { volume.UnregisterControlChangeNotify(this); } catch { }
      Marshal.ReleaseComObject(volume);
    }
  }
  public sealed class NativeOutput : IOutput, IDisposable {
    readonly IDeviceEnumerator enumerator=(IDeviceEnumerator)new EnumeratorObject();
    readonly Dictionary<string,IEndpoint> endpoints=new Dictionary<string,IEndpoint>();
    public IList<IEndpoint> Defaults() {
      var result=new List<IEndpoint>();
      // eRender(0), eConsole(0) and eMultimedia(1); no capture, no role/config changes.
      for(int role=0;role<2;role++) {
        IDevice device; Marshal.ThrowExceptionForHR(enumerator.GetDefaultAudioEndpoint(0,role,out device));
        try {
          string id; Marshal.ThrowExceptionForHR(device.GetId(out id));
          IEndpoint endpoint;
          if(!endpoints.TryGetValue(id,out endpoint)) { endpoint=new NativeEndpoint(device,id); endpoints.Add(id,endpoint); }
          if(!result.Contains(endpoint)) result.Add(endpoint);
        } finally { Marshal.ReleaseComObject(device); }
      }
      return result;
    }
    public void Dispose() { foreach(var e in endpoints.Values) e.Dispose(); Marshal.ReleaseComObject(enumerator); }
  }
  public static class Worker {
    public static int Run() {
      bool owned=false;
      using(var mutex=new Mutex(false,"Local\\OpenCodeVoiceOutputDucking-v1")) {
        try { owned=mutex.WaitOne(0); } catch(AbandonedMutexException) { owned=true; }
        if(!owned) { Console.WriteLine("0\terror\toutput_owner_busy"); return 2; }
        try {
          using(var output=new NativeOutput()) {
            var d=new Ducker(output);
            var host=typeof(Worker).Assembly.GetType("VoiceDucking.MediaPauseHost");
            if(host!=null) System.Runtime.CompilerServices.RuntimeHelpers.RunClassConstructor(host.TypeHandle);
            d.Playback=PlaybackSlot.Current;
            var clock=Stopwatch.StartNew();
            var queue=new BlockingCollection<string>(64);
            var reader=new Thread(()=> { try { string line; while((line=Console.ReadLine())!=null) queue.Add(line); } catch {} finally { queue.CompleteAdding(); } });
            reader.IsBackground=true; reader.Start(); Console.WriteLine("0\tok\tready");
            long idleSince=0; bool eof=false;
            try {
              while(!eof) {
                string line;
                if(queue.TryTake(out line,100)) {
                  var parts=line.Split('\t'); string id=parts.Length>0?parts[0]:"0";
                  try {
                    int number; Guid token;
                    if(parts.Length!=3 || !int.TryParse(id,out number) || number<1 || !Guid.TryParseExact(parts[2],"D",out token)) throw new Exception("protocol_invalid");
                    var now=clock.ElapsedMilliseconds;
                    if(parts[1]=="acquire") d.Acquire(parts[2],now);
                    else if(parts[1]=="beat") d.Beat(parts[2],now);
                    else if(parts[1]=="release") d.Release(parts[2],now);
                    else throw new Exception("protocol_invalid");
                    Console.WriteLine(id+"\tok\t"+(d.Fault??"ok"));
                  } catch(Exception e) {
                    var allowed=new HashSet<string> {"lease_closed","lease_expired","lease_capacity","restore_pending","user_override","output_device_changed","output_lost","output_unavailable","protocol_invalid"};
                    Console.WriteLine(id+"\terror\t"+(allowed.Contains(e.Message)?e.Message:"output_operation_failed"));
                  }
                }
                d.Tick(clock.ElapsedMilliseconds);
                if(queue.IsCompleted) eof=true;
                if(d.Count==0 && !d.RestorePending) {
                  if(idleSince==0) idleSince=clock.ElapsedMilliseconds;
                  if(clock.ElapsedMilliseconds-idleSince>30000) eof=true;
                } else idleSince=0;
              }
            } finally {
              d.Close(clock.ElapsedMilliseconds,"connection_closed");
              var until=clock.ElapsedMilliseconds+5000;
              while(d.RestorePending && clock.ElapsedMilliseconds<until) { Thread.Sleep(100); d.Tick(clock.ElapsedMilliseconds); }
            }
            return d.RestorePending?3:0;
          }
        } finally { if(owned) mutex.ReleaseMutex(); }
      }
    }
  }
}
