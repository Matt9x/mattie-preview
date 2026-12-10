param([switch]$RequestAccess, [switch]$Doctor)
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'

function Write-NewToasts($nativeItems, $previous, $current, [bool]$baseline) {
    foreach ($toast in $nativeItems) {
        if ($null -eq $toast) { continue }
        try {
            $timestamp = $toast.CreationTime.ToUniversalTime().ToString('o')
            $key = [string]$toast.Id + '|' + $timestamp + '|' + $toast.AppInfo.AppUserModelId
            if (-not $current.Add($key) -or $baseline -or $previous.Contains($key)) { continue }
            $binding = $toast.Notification.Visual.GetBinding('ToastGeneric')
            if ($null -eq $binding) { continue }
            $parts = @($binding.GetTextElements() | ForEach-Object { $_.Text } | Where-Object { $_ })
            if ($parts.Count -eq 0) { continue }
            $body = ($parts | Select-Object -Skip 1) -join ' '
            $event = [ordered]@{
                id = [string]$toast.Id; appName = $toast.AppInfo.DisplayInfo.DisplayName
                title = $parts[0].Substring(0, [Math]::Min(240, $parts[0].Length))
                body = $body.Substring(0, [Math]::Min(4000, $body.Length))
                timestamp = $timestamp
            }
            [Console]::WriteLine((ConvertTo-Json -Compress -InputObject $event))
        } catch { continue } # Toasts may disappear during enumeration.
    }
}

# Windows PowerShell 5.1 projects WinRT async operations through .NET Framework.
# Stdout is the private pipe to the Node watcher's in-memory filter.
try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.UI.Notifications.Management.UserNotificationListener, Windows.UI.Notifications, ContentType=WindowsRuntime]
    $null = [Windows.UI.Notifications.Management.UserNotificationListenerAccessStatus, Windows.UI.Notifications, ContentType=WindowsRuntime]
    $listener = [Windows.UI.Notifications.Management.UserNotificationListener]::Current
    $access = $listener.GetAccessStatus()
    if ($Doctor) {
        [Console]::WriteLine($access.ToString())
        switch ($access.ToString()) {
            'Allowed' { exit 0 }
            'Denied' { exit 3 }
            default { exit 4 }
        }
    }
    $null = [Windows.UI.Notifications.NotificationKinds, Windows.UI.Notifications, ContentType=WindowsRuntime]
    $null = [Windows.UI.Notifications.UserNotification, Windows.UI.Notifications, ContentType=WindowsRuntime]
    $operationName = 'IAsyncOperation' + [char]96 + '1'
    $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq $operationName
    } | Select-Object -First 1
    function Wait-Operation($operation, [Type]$resultType) {
        $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
        $task.GetAwaiter().GetResult()
    }
    if ($access.ToString() -eq 'Unspecified' -and $RequestAccess) {
        $access = Wait-Operation ($listener.RequestAccessAsync()) ([Windows.UI.Notifications.Management.UserNotificationListenerAccessStatus])
    }
    $list = [object].Assembly.GetType('System.Collections.Generic.IReadOnlyList' + [char]96 + '1')
    $itemsType = $list.MakeGenericType([Windows.UI.Notifications.UserNotification])
    $previous = [System.Collections.Generic.HashSet[string]]::new()
    $baseline = $true
    while ($access.ToString() -eq 'Allowed') {
        $nativeItems = @(Wait-Operation ($listener.GetNotificationsAsync([Windows.UI.Notifications.NotificationKinds]::Toast)) $itemsType)
        $current = [System.Collections.Generic.HashSet[string]]::new()
        Write-NewToasts $nativeItems $previous $current $baseline
        $previous = $current
        $baseline = $false
        Start-Sleep -Seconds 3
        $access = $listener.GetAccessStatus()
    }
    [Console]::Error.WriteLine('Windows notification access: ' + $access.ToString())
    exit 3
} catch {
    [Console]::Error.WriteLine('Windows notification listener API unavailable in this PowerShell host.')
    exit 4
}
