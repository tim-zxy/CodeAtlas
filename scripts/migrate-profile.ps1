[CmdletBinding()]
param([Parameter(Mandatory)][string]$ProfilePath,[Parameter(Mandatory)][string]$Destination,
      [Parameter(Mandatory)][string]$Node,[Parameter(Mandatory)][string]$Cli)
$ErrorActionPreference='Stop'
$source=(Resolve-Path -LiteralPath $ProfilePath).Path
$target=[IO.Path]::GetFullPath($Destination).TrimEnd('\')
if($source -eq $target -or $target.StartsWith($source+'\',[StringComparison]::OrdinalIgnoreCase) -or
   $source.StartsWith($target+'\',[StringComparison]::OrdinalIgnoreCase) -or (Test-Path -LiteralPath $target)){
  throw 'MIGRATION_REQUIRES_NEW_INDEPENDENT_PROFILE'
}
if((Get-Item -LiteralPath $source -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'PROFILE_ALREADY_REDIRECTED'}
foreach($path in @($source,$target)){
  $ancestor=[IO.DirectoryInfo]::new($path)
  while($ancestor){
    if($ancestor.Exists -and ($ancestor.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'MIGRATION_PATH_CONTAINS_LINK'}
    $ancestor=$ancestor.Parent
  }
}
$db=Join-Path $source 'codeatlas.db'
if(!(Test-Path -LiteralPath $db -PathType Leaf)){throw 'PROFILE_NOT_FOUND'}
$parent=[IO.Path]::GetDirectoryName($source)
$token=[guid]::NewGuid().ToString('N')
$previous=Join-Path $parent ('.codeatlas-before-migration-'+$token)
$stagedLink=Join-Path $parent ('.codeatlas-location-'+$token)
$targetParent=[IO.Path]::GetDirectoryName($target)
$stage=Join-Path $targetParent ('.codeatlas-migration-'+$token)
function FileDigest([string]$path){
  $stream=[IO.File]::OpenRead($path)
  $algorithm=[Security.Cryptography.SHA256]::Create()
  try{return [BitConverter]::ToString($algorithm.ComputeHash($stream))}finally{$algorithm.Dispose();$stream.Dispose()}
}
# Deny write access to the old SQLite file, including idle writable connections.
$guard=[IO.File]::Open($db,'Open','Read',([IO.FileShare]::Read -bor [IO.FileShare]::Delete))
$attributes=[IO.File]::GetAttributes($db)
$frozen=$false
try{
  $files=@(Get-ChildItem -LiteralPath $source -Force | Where-Object Name -notin @('codeatlas.db','codeatlas.db-shm','codeatlas.db-wal','codeatlas.db-journal','objects','cache','diagnostics','backups','migration-receipt.json'))
  foreach($entry in @(Get-ChildItem -LiteralPath $source -Recurse -Force)){
    if($entry.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'PROFILE_CONTAINS_LINK'}
  }
  # Restore reads the committed WAL snapshot and verifies database and CAS integrity.
  $null=& $Node $Cli backup restore $source $stage --require-quiescent
  if($LASTEXITCODE -ne 0){throw 'MIGRATION_RESTORE_FAILED'}
  # Restore already created and checked the pre-schema3 rollback bundle and
  # rebound the receipt to the staged DB. Preserve all other user backups.
  $backupDir=Join-Path $source 'backups'
  if(Test-Path -LiteralPath $backupDir -PathType Container){
    $stagedBackups=Join-Path $stage 'backups'
    [void][IO.Directory]::CreateDirectory($stagedBackups)
    foreach($entry in Get-ChildItem -LiteralPath $backupDir -Force){
      if($entry.Name -eq 'pre-schema3' -and (Test-Path -LiteralPath (Join-Path $stage 'migration-receipt.json'))){continue}
      Copy-Item -LiteralPath $entry.FullName -Destination $stagedBackups -Recurse -Force
      $contents=if($entry.PSIsContainer){Get-ChildItem -LiteralPath $entry.FullName -File -Recurse -Force}else{$entry}
      foreach($file in $contents){
        $copy=Join-Path $stage $file.FullName.Substring($source.Length+1)
        if((FileDigest $file.FullName) -ne (FileDigest $copy)){throw 'MIGRATION_FILE_HASH_MISMATCH'}
      }
    }
  }
  foreach($entry in $files){
    Copy-Item -LiteralPath $entry.FullName -Destination $stage -Recurse -Force
    $contents=if($entry.PSIsContainer){Get-ChildItem -LiteralPath $entry.FullName -File -Recurse -Force}else{$entry}
    foreach($file in $contents){
      $copy=Join-Path $stage $file.FullName.Substring($source.Length+1)
      if((FileDigest $file.FullName) -ne (FileDigest $copy)){throw 'MIGRATION_FILE_HASH_MISMATCH'}
    }
  }
  [IO.Directory]::Move($stage,$target)
  New-Item -ItemType Junction -Path $stagedLink -Target $target | Out-Null
  if((Resolve-Path -LiteralPath $source).Path -ne $source -or [IO.Path]::GetDirectoryName($previous) -ne $parent){throw 'UNEXPECTED_MIGRATION_PATH'}
  # Windows prevents renaming the parent while the child file handle is open.
  # Freeze the old database before closing the guard and swapping the locator.
  [IO.File]::SetAttributes($db,($attributes -bor [IO.FileAttributes]::ReadOnly))
  $frozen=$true
  $guard.Dispose()
  [IO.Directory]::Move($source,$previous)
  try{[IO.Directory]::Move($stagedLink,$source)}catch{[IO.Directory]::Move($previous,$source);throw}
  [ordered]@{profile=$source;destination=$target;previous=$previous;verified=$true}|ConvertTo-Json
}finally{
  $guard.Dispose()
  if($frozen){
    $original=if(Test-Path -LiteralPath $previous){Join-Path $previous 'codeatlas.db'}else{$db}
    [IO.File]::SetAttributes($original,$attributes)
  }
  if(Test-Path -LiteralPath $stage){
    $resolved=(Resolve-Path -LiteralPath $stage).Path
    if($resolved -ne $stage -or [IO.Path]::GetDirectoryName($resolved) -ne $targetParent -or [IO.Path]::GetFileName($resolved) -ne ('.codeatlas-migration-'+$token)){throw 'UNEXPECTED_STAGING_PATH'}
    Remove-Item -LiteralPath $resolved -Recurse -Force
  }
  if(Test-Path -LiteralPath $stagedLink){
    $item=Get-Item -LiteralPath $stagedLink -Force
    if($item.LinkType -eq 'Junction' -and $item.Parent.FullName -eq $parent){[IO.Directory]::Delete($stagedLink)}
  }
}
