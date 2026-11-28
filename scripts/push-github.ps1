# ============================================================================
# Push initial vers GitHub quand Git Credential Manager n'a pas de terminal
# interactif (cas rencontré ici : « /dev/tty: No such device or address »).
# ----------------------------------------------------------------------------
# Le token n'est jamais écrit dans un fichier ni affiché : il est demandé sous
# forme masquée, ou lu dans la variable d'environnement GITHUB_TOKEN si elle
# existe déjà dans ton terminal.
#
# Usage :
#   .\scripts\push-github.ps1
#   $env:GITHUB_TOKEN = 'ghp_xxx'; .\scripts\push-github.ps1
#
# Création du token : GitHub → Settings → Developer settings → Personal access
# tokens → Fine-grained tokens → New token → dépôt « Conception-d-une-... »
# → permission « Contents : Read and write ».
# ============================================================================
param(
  [string] $Remote = 'origin',
  [string] $Branch = 'main'
)

$ErrorActionPreference = 'Stop'

$token = $env:GITHUB_TOKEN
if ([string]::IsNullOrWhiteSpace($token)) {
  $secure = Read-Host 'Token d''accès personnel GitHub (saisie masquée)' -AsSecureString
  $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try {
    $token = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    $secure.Dispose()
  }
}
if ([string]::IsNullOrWhiteSpace($token)) {
  throw 'Token vide — annulation.'
}

$env:GIT_TERMINAL_PROMPT = '0'
try {
  # http.extraHeader court-circuite le credential helper : aucun dialogue GUI.
  git -c "http.extraHeader=Authorization: Bearer $token" push -u $Remote $Branch
  if ($LASTEXITCODE -ne 0) { throw "git push a échoué (code $LASTEXITCODE)" }
  Write-Host 'Push terminé — le dépôt distant contient la branche main.'
} finally {
  $token = $null
}
