[CmdletBinding()]
param([Parameter(Mandatory)][string]$Source,[Parameter(Mandatory)][string]$Destination,
      [Parameter(Mandatory)][string]$Node,[Parameter(Mandatory)][string]$Worker)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$OutputEncoding=[Console]::OutputEncoding
function Check-Ancestors([string]$path) {
  $p=[IO.DirectoryInfo]::new($path)
  while($null -ne $p) {
    if($p.Exists -and ($p.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'MIGRATION_PATH_CONTAINS_LINK'}
    $p=$p.Parent
  }
}
$guards=@()
$stage=$null
try {
  $src=(Get-Item -LiteralPath $Source -Force).FullName
  $target=[IO.Path]::GetFullPath($Destination).TrimEnd('\')
  $folder=[IO.Directory]::Exists($src)
  $db=if($folder){Join-Path $src 'codeatlas.db'}else{$src}
  $parent=[IO.Path]::GetDirectoryName($target)
  if(!$parent -or $src -eq $target -or $target.StartsWith($src+'\',[StringComparison]::OrdinalIgnoreCase) -or $src.StartsWith($target+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'MIGRATION_REQUIRES_NEW_INDEPENDENT_PROFILE'}
  Check-Ancestors ([IO.Path]::GetDirectoryName($db))
  Check-Ancestors $parent
  if(Test-Path -LiteralPath $target){throw 'DESTINATION_EXISTS'}
  if(!(Test-Path -LiteralPath $db -PathType Leaf)){throw 'PROFILE_NOT_FOUND'}
  $paths=@($db)
  if($folder -and [IO.File]::Exists((Join-Path $src 'config.yaml'))){$paths+=Join-Path $src 'config.yaml'}
  foreach($path in $paths){
    if((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'MIGRATION_PATH_CONTAINS_LINK'}
    try {$guards += [IO.File]::Open($path,'Open','Read','Read')}catch{throw 'SOURCE_CLIENT_OR_WRITER_ACTIVE'}
  }
  foreach($suffix in @('-wal','-shm','-journal')){
    $p=$db+$suffix
    if([IO.File]::Exists($p)){
      if((Get-Item -LiteralPath $p -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'MIGRATION_PATH_CONTAINS_LINK'}
      try {$guards += [IO.File]::Open($p,'Open','Read','Read')}catch{throw 'SOURCE_CLIENT_OR_WRITER_ACTIVE'}
    }
  }
  [void][IO.Directory]::CreateDirectory($parent)
  $stage=Join-Path $parent ('.codeatlas-forward-'+[guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($stage)
  $result=& $Node $Worker $src $stage
  if($LASTEXITCODE -ne 0){throw 'MIGRATION_WORKER_FAILED'}
  $receipt=$result | ConvertFrom-Json
  if(!$receipt.error){
    # No replacement: a second migrator or newly created target wins the race.
    [IO.Directory]::Move($stage,$target)
    $stage=$null
  }
  $result
}catch{
  $message=$_.Exception.Message
  if($message -notmatch '^[A-Z][A-Z0-9_]+$'){$message='MIGRATION_FAILED'}
  @{error=$message}|ConvertTo-Json -Compress
}finally{
  foreach($guard in $guards){$guard.Dispose()}
  if($stage -and [IO.Directory]::Exists($stage)){
    $actual=(Resolve-Path -LiteralPath $stage).Path
    if($actual -ne $stage -or [IO.Path]::GetDirectoryName($actual) -ne $parent -or [IO.Path]::GetFileName($actual) -notmatch '^\.codeatlas-forward-[0-9a-f]{32}$'){throw 'UNEXPECTED_STAGING_PATH'}
    Remove-Item -LiteralPath $actual -Recurse -Force
  }
}
