[CmdletBinding(DefaultParameterSetName='Install')]
param(
  [Parameter(Mandatory,ParameterSetName='Install')][string]$Archive,
  [Parameter(Mandatory,ParameterSetName='Install')][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$Sha256,
  [Parameter(Mandatory,ParameterSetName='Remove')][switch]$Uninstall,
  [string]$InstallRoot=(Join-Path $env:LOCALAPPDATA 'Programs/CodeAtlas'),
  [Parameter(ParameterSetName='Install')][string]$DataHome
)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$target=[IO.Path]::GetFullPath($InstallRoot).TrimEnd([IO.Path]::DirectorySeparatorChar)
$parent=[IO.Path]::GetDirectoryName($target)
if(!$parent -or $target -eq [IO.Path]::GetPathRoot($target) -or [IO.Path]::GetFileName($target) -ne 'CodeAtlas'){throw 'InstallRoot must end in a dedicated CodeAtlas directory'}
function Test-Payload([string]$directory){
  if((Get-Item -LiteralPath $directory -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Installation root must be a regular directory'}
  $package=Get-Content -LiteralPath (Join-Path $directory 'app/package.json') -Raw | ConvertFrom-Json
  if($package.name -ne '@codeatlas/cli'){throw 'Unknown installation'}
  $entries=Get-Content -LiteralPath (Join-Path $directory 'manifest.json') -Raw | ConvertFrom-Json
  $allowed=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach($entry in $entries){
    $file=[IO.Path]::GetFullPath((Join-Path $directory $entry.path))
    if(!$file.StartsWith($directory+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase) -or !$allowed.Add($file)){throw 'Invalid manifest path'}
    if((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $entry.sha256){throw "File checksum mismatch: $($entry.path)"}
  }
  foreach($name in @('manifest.json','data-home.json')){[void]$allowed.Add((Join-Path $directory $name))}
  foreach($file in Get-ChildItem -LiteralPath $directory -Recurse -Force){
    if(($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or (!$file.PSIsContainer -and !$allowed.Contains($file.FullName))){throw 'Installation contains unrecognized files or links'}
  }
  return $package.version
}
function Test-RegularPath([string]$path){
  $item=[IO.DirectoryInfo]::new([IO.Path]::GetFullPath($path))
  while($item){
    if(($item.Exists -or [IO.File]::Exists($item.FullName)) -and ([IO.File]::GetAttributes($item.FullName) -band [IO.FileAttributes]::ReparsePoint)){throw 'INSTALL_PROFILE_PATH_LINK'}
    $item=$item.Parent
  }
}
function Get-ManagedProfiles([string]$homePath){
  $root=Join-Path $homePath 'profiles'
  Test-RegularPath $root
  $result=@{}
  if(Test-Path -LiteralPath $root){
    foreach($d in Get-ChildItem -LiteralPath $root -Directory -Force){
      if($d.Name -notmatch '^[a-z0-9][a-z0-9_-]{0,63}$'){continue}
      Test-RegularPath $d.FullName
      $db=Join-Path $d.FullName 'codeatlas.db'
      if(Test-Path -LiteralPath $db -PathType Leaf){
        Test-RegularPath $db
        $result[$d.Name]=$d.FullName
      }
    }
  }
  return $result
}
function Get-InstallationData([string]$root){
  $locator=Join-Path $root 'data-home.json'
  if(Test-Path -LiteralPath $locator){
    Test-RegularPath $locator
    $value=(Get-Content -LiteralPath $locator -Raw | ConvertFrom-Json).dataHome
    if(!$value -or ![IO.Path]::IsPathRooted($value)){throw 'INVALID_INSTALL_LOCATOR'}
    return [IO.Path]::GetFullPath($value)
  }
  return (Join-Path $env:LOCALAPPDATA 'CodeAtlas')
}
function Get-ProfileGeneration([string]$root){
  $value=(Get-Content -LiteralPath (Join-Path $root 'app/package.json') -Raw |ConvertFrom-Json).codeatlasProfileSchema
  if($null -eq $value){return 2}
  if($value -notin 3,4){throw 'UNRECOGNIZED_PACKAGE_PROFILE_SCHEMA'}
  return [int]$value
}
if($Uninstall){
  if(!(Test-Path -LiteralPath $target)){return}
  if((Resolve-Path -LiteralPath $target).Path -ne $target){throw 'Unexpected removal target'}
  $version=Test-Payload $target
  Remove-Item -LiteralPath $target -Recurse -Force
  [ordered]@{uninstalled=$version;target=$target}|ConvertTo-Json
  return
}
if((Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash -ne $Sha256){throw 'Archive checksum mismatch'}
[void][IO.Directory]::CreateDirectory($parent)
$stage=Join-Path $parent ('.codeatlas-stage-'+[guid]::NewGuid().ToString('N'))
$old=$null
$guards=@()
try{
  $zip=[IO.Compression.ZipFile]::OpenRead((Resolve-Path -LiteralPath $Archive).Path)
  try{
    if($zip.Entries.Count -gt 30000 -or ($zip.Entries|Measure-Object Length -Sum).Sum -gt 1GB){throw 'Archive exceeds limits'}
    foreach($e in $zip.Entries){
      if(!$e.FullName.StartsWith('CodeAtlas/') -or $e.FullName.Contains('\') -or $e.FullName.Contains(':') -or ($e.FullName.Split('/') -contains '..') -or (($e.ExternalAttributes -shr 16) -band 0xF000) -eq 0xA000){throw 'Invalid package entry'}
    }
  }finally{$zip.Dispose()}
  [IO.Compression.ZipFile]::ExtractToDirectory((Resolve-Path -LiteralPath $Archive).Path,$stage)
  $candidate=(Resolve-Path -LiteralPath (Join-Path $stage 'CodeAtlas')).Path
  $version=Test-Payload $candidate
  if($DataHome){
    $dataPath=[IO.Path]::GetFullPath($DataHome)
    if($dataPath -eq $target -or $dataPath.StartsWith($target+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)){throw 'DataHome must be outside InstallRoot'}
    @{dataHome=$dataPath}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $candidate 'data-home.json') -Encoding utf8
  }elseif(Test-Path -LiteralPath (Join-Path $target 'data-home.json')){
    Copy-Item -LiteralPath (Join-Path $target 'data-home.json') -Destination $candidate
  }
  $newSchema=Get-ProfileGeneration $candidate
  $hasOld=Test-Path -LiteralPath $target
  $oldSchema=if($hasOld){$null=Test-Payload $target;Get-ProfileGeneration $target}else{$null}
  if($oldSchema -ge 3 -or $newSchema -ge 3){
    $separator=[IO.Path]::DirectorySeparatorChar
    $alternate=[IO.Path]::AltDirectorySeparatorChar
    $newHome=(Get-InstallationData $candidate).TrimEnd($separator,$alternate)
    $previous=@{}
    $legacySwitch=$hasOld -and (($oldSchema -eq 2) -ne ($newSchema -eq 2))
    $schema4Rollback=$hasOld -and ($oldSchema -eq 4) -and ($newSchema -eq 3)
    if($legacySwitch -or $schema4Rollback){
      $previousHome=(Get-InstallationData $target).TrimEnd($separator,$alternate)
      if(!$DataHome -or $previousHome -eq $newHome -or $previousHome.StartsWith($newHome+$separator,[StringComparison]::OrdinalIgnoreCase) -or $newHome.StartsWith($previousHome+$separator,[StringComparison]::OrdinalIgnoreCase)){throw 'SCHEMA_SWITCH_REQUIRES_INDEPENDENT_DATA_HOME'}
      if($legacySwitch){$previous=Get-ManagedProfiles $previousHome}
    }
    $selected=Get-ManagedProfiles $newHome
    if($legacySwitch){
      foreach($name in $previous.Keys){if(!$selected.ContainsKey($name)){throw 'MIGRATED_PROFILE_REQUIRED'}}
      if($previous.Count -gt 0){
        foreach($name in $selected.Keys){if(!$previous.ContainsKey($name)){throw 'MIGRATION_RECEIPT_MISMATCH'}}
      }
    }
    foreach($dir in @($previous.Values)+@($selected.Values)){
      $guards+=[IO.File]::Open((Join-Path $dir 'codeatlas.db'),'Open','Read','Read')
    }
    $checker=if($newSchema -ge 3){$candidate}else{$target}
    $node=Join-Path $checker 'runtime/node.exe'
    $check=Join-Path $checker 'app/dist/install-profile-check.js'
    $direction=if($newSchema -ge 3){'current'}else{'rollback'}
    foreach($name in $selected.Keys){
      $callArgs=@($check,$direction,$selected[$name])
      if($previous.ContainsKey($name)){$callArgs+=$previous[$name]}
      & $node @callArgs
      if($LASTEXITCODE -ne 0){throw 'INSTALL_PROFILE_VALIDATION_FAILED'}
    }
  }
  if(Test-Path -LiteralPath $target){
    if((Resolve-Path -LiteralPath $target).Path -ne $target){throw 'Unexpected upgrade target'}
    $old=Join-Path $parent ('.codeatlas-rollback-'+[guid]::NewGuid().ToString('N'))
    Move-Item -LiteralPath $target -Destination $old
  }
  try{Move-Item -LiteralPath $candidate -Destination $target}catch{if($old){Move-Item -LiteralPath $old -Destination $target};throw}
  [ordered]@{installed=$version;target=$target;previousInstall=$old}|ConvertTo-Json
}finally{
  foreach($guard in $guards){$guard.Dispose()}
  if(Test-Path -LiteralPath $stage){
    $resolved=(Resolve-Path -LiteralPath $stage).Path
    if([IO.Path]::GetDirectoryName($resolved) -ne $parent -or [IO.Path]::GetFileName($resolved) -notmatch '^\.codeatlas-stage-[a-f0-9]{32}$'){throw 'Unexpected staging path'}
    Remove-Item -LiteralPath $resolved -Recurse -Force
  }
}
