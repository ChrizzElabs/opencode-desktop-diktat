# Runtime entry for the prebuilt Windows output worker.
$ErrorActionPreference = 'Stop'
try {
    # Do not resolve commands through the inherited Windows/PowerShell 7 module path.
    $assembly = [IO.Path]::Combine($PSScriptRoot, 'voice-ducking-native.dll')
    $stream = [IO.File]::OpenRead($assembly)
    try {
        $sha256 = [Security.Cryptography.SHA256]::Create()
        try {
            $hash = [BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
        } finally { $sha256.Dispose() }
        if ($hash -notin @('31a0dde7998b1e4459a41c862e6623ea1e67280f4a7d020cb7ca584390d60ff2', 'ea236997c7e85baed2ea03e101f72a566aa81b3fdb6a59e19a2aba8f83b77c57')) { throw 'output_assembly_drift' }
        [void][Reflection.Assembly]::LoadFrom($assembly)
    } finally { $stream.Dispose() }
    exit [VoiceDucking.Worker]::Run()
} catch {
    [Console]::WriteLine("0`terror`toutput_worker_failed")
    exit 2
}
