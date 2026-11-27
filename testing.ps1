$key = "sk_live_79e8239d8584b441eb5da55c87e7b8a950fe1846"
$jobs = 1..20 | ForEach-Object {
  Start-Job -ScriptBlock {
    param($k, $i)
    try {
      $r = Invoke-WebRequest -Uri "http://localhost:5000/v1/generations" -Method POST `
        -Headers @{ Authorization = "Bearer $k"; "Content-Type" = "application/json" } `
        -Body "{`"prompt`":`"Concurrent test $i`",`"duration_sec`":30,`"license`":`"royalty_free`"}"
      return $r.StatusCode
    } catch {
      return $_.Exception.Response.StatusCode.value__
    }
  } -ArgumentList $key, $_
}
$results = $jobs | Wait-Job | Receive-Job
$jobs | Remove-Job
$results | Group-Object | Select-Object Name, Count