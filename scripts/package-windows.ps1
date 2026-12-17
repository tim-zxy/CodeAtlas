param([Parameter(Mandatory)][string]$OutputDirectory,[string]$RuntimeLicense)
$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$true
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$destination=[IO.Path]::GetFullPath($OutputDirectory)
if(Test-Path $destination){throw 'Choose a new output directory'}
$node=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$nodeDirectory=Split-Path -Parent $node
$nodeIdentity=& $node -p "[process.versions.node, process.platform, process.arch].join('/')"
if($nodeIdentity -cne '24.15.0/win32/x64'){throw "Windows x64 packaging requires Node.js 24.15.0 (found $nodeIdentity)"}
$npm=Join-Path $nodeDirectory 'node_modules/npm/bin/npm-cli.js'
if(!(Test-Path -LiteralPath $npm -PathType Leaf)){throw 'npm must be installed alongside the Windows packaging runtime'}
$previousPath=$env:Path
$stage=Join-Path $destination 'CodeAtlas'
$app=Join-Path $stage 'app'
$runtime=Join-Path $stage 'runtime'
$bin=Join-Path $stage 'bin'
New-Item -Type Directory -Path $app,$runtime,$bin -Force | Out-Null
Push-Location $root
try{
  $env:Path=$nodeDirectory+[IO.Path]::PathSeparator+$previousPath
  & $node $npm run build | Out-Host
  $pack=@(& $node $npm pack --json --pack-destination $destination | ConvertFrom-Json)[0]
  $tarball=Join-Path $destination $pack.filename
  tar.exe -xzf $tarball -C $app --strip-components=1
  Copy-Item package-lock.json $app
  Push-Location $app
  try{
    & $node $npm ci --omit=dev --ignore-scripts --no-audit --no-fund | Out-Host
    & $node $npm sbom --package-lock-only --omit=dev --sbom-format=cyclonedx | Set-Content (Join-Path $stage 'sbom.json') -Encoding utf8
  }finally{Pop-Location}
  Copy-Item -LiteralPath $node -Destination $runtime
  & $node -p "process.release.name + ' ' + process.version" | Set-Content (Join-Path $runtime 'VERSION')
  $license=Join-Path $runtime 'LICENSE'
  if($RuntimeLicense){
    Copy-Item -LiteralPath $RuntimeLicense -Destination $license
  }else{
    $licenseUri='https://raw.githubusercontent.com/nodejs/node/'+(& $node -p 'process.version')+'/LICENSE'
    Invoke-WebRequest -Uri $licenseUri -OutFile $license
  }
  if((Get-Item $license).Length -lt 500){throw 'Missing Node runtime license'}
  '@echo off' , '"%~dp0..\runtime\node.exe" "%~dp0..\app\dist\cli.js" %*' | Set-Content (Join-Path $bin 'codeatlas.cmd') -Encoding ascii
  $manifest=Get-ChildItem -Recurse -File $stage | ForEach-Object {
    [ordered]@{path=[IO.Path]::GetRelativePath($stage,$_.FullName).Replace('\','/');sha256=(Get-FileHash -LiteralPath $_.FullName).Hash.ToLowerInvariant();bytes=$_.Length}
  }
  $manifest | ConvertTo-Json | Set-Content (Join-Path $stage 'manifest.json')
  $zip=Join-Path $destination 'codeatlas-windows-x64.zip'
  tar.exe -acf $zip -C $destination 'CodeAtlas'
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'install-windows.ps1') -Destination $destination
  [ordered]@{tarball=$tarball;tarballBytes=(Get-Item $tarball).Length;zip=$zip;zipBytes=(Get-Item $zip).Length;runtimeBytes=(Get-Item $node).Length;unpackedBytes=(Get-ChildItem $stage -Recurse -File|Measure-Object Length -Sum).Sum;sha256=(Get-FileHash $zip).Hash} | ConvertTo-Json
}finally{$env:Path=$previousPath;Pop-Location}
