# Windows only. Independent recognizers keep fixed choices out of dictation.
# No microphone, audio playback, external provider, or audio files.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$zh = [Globalization.CultureInfo]::GetCultureInfo('zh-CN')
$format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$synth = [System.Speech.Synthesis.SpeechSynthesizer]::new()
$asr = [System.Speech.Recognition.SpeechRecognitionEngine]::new($zh)
$dictation = $null
try {
    $synth.SelectVoice('Microsoft Huihui Desktop')
    $builder = [System.Speech.Recognition.GrammarBuilder]::new()
    $builder.Culture = $zh
    $phrases = [string[]]('改到右边','改到左边','改到上边','改到下边','停止任务','停止操作','你好','嗯嗯')
    $synthesisOnly = @('不要改到右边','改到左边吗','改到上边还是下边','改到左边不对改到右边','不要停止任务','停止操作了吗','改改到右边吗','改改到左边不对改到上边')
    $builder.Append([System.Speech.Recognition.Choices]::new($phrases))
    $asr.LoadGrammar([System.Speech.Recognition.Grammar]::new($builder))
    while ($null -ne ($line = [Console]::ReadLine())) {
        $request = ConvertFrom-Json -InputObject $line
        if ($request.phrase -in $phrases -or $request.phrase -in $synthesisOnly) {
            $stream = [IO.MemoryStream]::new()
            try {
                $synth.SetOutputToAudioStream($stream, $format)
                $synth.Speak($request.phrase)
                $synth.SetOutputToNull()
                $reply = @{ pcm = [Convert]::ToBase64String($stream.ToArray()) }
            } finally { $stream.Dispose() }
        } else {
            $recognizer = $asr
            if ($request.dictation -eq $true) {
                if ($null -eq $dictation) {
                    $dictation = [System.Speech.Recognition.SpeechRecognitionEngine]::new($zh)
                    $dictation.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
                }
                $recognizer = $dictation
            }
            $stream = [IO.MemoryStream]::new([Convert]::FromBase64String($request.wav))
            try {
                $recognizer.SetInputToWaveStream($stream)
                $heard = $recognizer.Recognize([TimeSpan]::FromSeconds(4))
                $recognizer.SetInputToNull()
                $reply = @{ text = $heard.Text; confidence = $heard.Confidence }
            } finally { $stream.Dispose() }
        }
        [Console]::WriteLine((ConvertTo-Json -Compress -InputObject $reply))
    }
} finally {
    if ($null -ne $dictation) { $dictation.Dispose() }
    $synth.Dispose()
    $asr.Dispose()
}
