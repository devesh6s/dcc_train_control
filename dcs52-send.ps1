# dcs52-send.ps1 - serial bridge for the DCS52 web server
# Writes one or more LocoNet frames (prebuilt, space-hex separated, ';'-delimited list)
# to the DCS52 USB serial port and verifies the bus echo of each frame.
#
# Output lines (machine readable):
#   TX <hex>          - frame written
#   RX <hex>          - frame seen on the bus
#   RESULT OK        - all frames echoed
#   RESULT NOECHO    - written, but some frame never echoed
#   RESULT FAIL <msg>- port error etc. (exit code 1)
param(
    [Parameter(Mandatory)][string]$Frames,   # e.g. "A0 03 10 4C;A1 03 20 7D"
    [string]$Port = "COM3",
    [int]$ListenSeconds = 3,
    [string]$Delays = ""                      # comma-separated ms to wait before each frame, e.g. "0;500"
)

try {
    $sp = New-Object System.IO.Ports.SerialPort($Port, 57600, "None", 8, "One")
    $sp.Open()
    Start-Sleep -Milliseconds 200

    $frameList = @()
    foreach ($fh in $Frames.Split(';')) {
        $t = $fh.Trim()
        if ($t -ne "") { $frameList += $t }
    }
    $delays = @()
    if ($Delays -ne "") { foreach ($d in $Delays.Split(',')) { $delays += [int]$d.Trim() } }
    for ($i = 0; $i -lt $frameList.Count; $i++) {
        if ($i -lt $delays.Count -and $delays[$i] -gt 0) { Start-Sleep -Milliseconds $delays[$i] }
        $fh = $frameList[$i]
        $tokens = $fh -split '\s+'
        $fb = New-Object byte[] $tokens.Count
        for ($j = 0; $j -lt $tokens.Count; $j++) { $fb[$j] = [Convert]::ToByte($tokens[$j], 16) }
        $sp.Write($fb, 0, $fb.Length)
        Write-Output ("TX {0}" -f $fh)
        Start-Sleep -Milliseconds 100
    }

    $confirmed = @{}
    foreach ($fh in $frameList) { $confirmed[$fh.ToUpper()] = $false }

    $cur = New-Object System.Collections.Generic.List[byte]
    $bytes = [byte[]]::new(1024)
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.Elapsed -lt [TimeSpan]::FromSeconds($ListenSeconds)) {
        $n = $sp.BytesToRead
        if ($n -gt 0) {
            $read = $sp.Read($bytes, 0, [Math]::Min($n, 1024))
            for ($i = 0; $i -lt $read; $i++) {
                $b = $bytes[$i]
                if ($cur.Count -eq 0) {
                    if ($b -ge 0x80) { $cur.Add($b) }
                }
                else {
                    $cur.Add($b)
                    $chk = 0xFF
                    foreach ($x in $cur) { $chk = $chk -bxor $x }
                    if ($cur.Count -ge 2 -and $chk -eq 0x00) {
                        $h = (($cur.ToArray() | ForEach-Object { $_.ToString('X2') }) -join ' ')
                        if ($confirmed.ContainsKey($h.ToUpper())) { $confirmed[$h.ToUpper()] = $true }
                        Write-Output ("RX {0}" -f $h)
                        $cur.Clear()
                    }
                    if ($cur.Count -gt 24) { while ($cur.Count -gt 1) { $cur.RemoveAt(0) } }
                }
            }
        }
        Start-Sleep -Milliseconds 10
    }
    $sp.Close()
    $sp.Dispose()   # release the COM handle; without this the process can hang on exit

    $missed = 0
    foreach ($fh in $frameList) { if (-not $confirmed[$fh.ToUpper()]) { $missed++ } }
    if ($missed -eq 0) { Write-Output "RESULT OK" } else { Write-Output "RESULT NOECHO" }
    exit 0
}
catch {
    Write-Output ("RESULT FAIL {0}" -f $_.Exception.Message)
    exit 1
}
