# Windows only. In-memory synthesis and recognition with a fixed grammar.
# No microphone, audio playback, external provider, or audio files.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$zh = [Globalization.CultureInfo]::GetCultureInfo('zh-CN')
$format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$synth = [System.Speech.Synthesis.SpeechSynthesizer]::new()
$asr = [System.Speech.Recognition.SpeechRecognitionEngine]::new($zh)
try {
    $synth.SelectVoice('Microsoft Huihui Desktop')
    $builder = [System.Speech.Recognition.GrammarBuilder]::new()
    $builder.Culture = $zh
    $phrases = [string[]]('改到右边','改到左边','改到上边','改到下边','停止任务','停止操作','你好','嗯嗯')
    $builder.Append([System.Speech.Recognition.Choices]::new($phrases))
    $asr.LoadGrammar([System.Speech.Recognition.Grammar]::new($builder))
    while ($null -ne ($line = [Console]::ReadLine())) {
        $request = ConvertFrom-Json -InputObject $line
        if ($request.phrase -in $phrases) {
            $stream = [IO.MemoryStream]::new()
            try {
                $synth.SetOutputToAudioStream($stream, $format)
                $synth.Speak($request.phrase)
                $synth.SetOutputToNull()
                $reply = @{ pcm = [Convert]::ToBase64String($stream.ToArray()) }
            } finally { $stream.Dispose() }
        } else {
            $stream = [IO.MemoryStream]::new([Convert]::FromBase64String($request.wav))
            try {
                $asr.SetInputToWaveStream($stream)
                $heard = $asr.Recognize([TimeSpan]::FromSeconds(4))
                $asr.SetInputToNull()
                $reply = @{ text = $heard.Text; confidence = $heard.Confidence }
            } finally { $stream.Dispose() }
        }
        [Console]::WriteLine((ConvertTo-Json -Compress -InputObject $reply))
    }
} finally {
    $synth.Dispose()
    $asr.Dispose()
}
