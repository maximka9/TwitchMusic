$ErrorActionPreference = 'Stop'
function Invoke-BuildStep($exe, $arguments) {
    & $exe @arguments
    if ($LASTEXITCODE) { throw "$exe failed ($LASTEXITCODE)" }
}
Invoke-BuildStep '.\node_modules\.bin\tsc.cmd' @('--noEmit','--jsx','react-jsx','--moduleResolution','bundler','--module','esnext','--target','es2022','--types','vite/client','--skipLibCheck','main.tsx')
Invoke-BuildStep '.\node_modules\.bin\vite.cmd' @('build')
Invoke-BuildStep '.\.venv\Scripts\python.exe' @('-m','pytest','-q')
Invoke-BuildStep '.\.venv\Scripts\python.exe' @('app.py','--self-test')
Invoke-BuildStep '.\.venv\Scripts\python.exe' @('-m','PyInstaller','--noconfirm','--onefile','--windowed','--distpath','release','--name','CAMCA Music','--add-data','dist;dist','--hidden-import','keyring.backends.Windows','--hidden-import','pystray._win32','--hidden-import','pynput.keyboard._win32','--hidden-import','pynput.mouse._win32','--collect-all','tzdata','--collect-submodules','python_socks','--collect-submodules','socksio','--collect-submodules','uvicorn','--exclude-module','pytest','app.py')
$test = Start-Process -FilePath '.\release\CAMCA Music.exe' -ArgumentList '--self-test' -WindowStyle Hidden -Wait -PassThru
if ($test.ExitCode -ne 0) { throw "EXE self-test failed ($($test.ExitCode))" }

