extends RefCounted

const ASK_FOR_THE_TREE: String = "--ask-for-the-tree"
const ASKED: String = "gdharness asked for the accessibility tree"
const UNASKED: String = "gdharness could not ask for the accessibility tree"
const WAIT_MS: int = 45000
const QUESTION: String = r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
$window = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Handle)
$null = [System.Windows.Automation.TreeWalker]::RawViewWalker.GetFirstChild($window)
"""

var _pid: int = 0
var _began_ms: int = 0


static func wanted(given: PackedStringArray) -> bool:
	return (
		given.has(ASK_FOR_THE_TREE)
		and OS.get_name() == "Windows"
		and DisplayServer.get_name() != "headless"
	)


func start() -> String:
	var handle: int = DisplayServer.window_get_native_handle(DisplayServer.WINDOW_HANDLE)
	if handle == 0:
		return "the engine has no window to ask"
	# The system PowerShell by path, so no powershell.exe earlier on PATH runs.
	var shell: String = OS.get_environment("SystemRoot").path_join(
		"System32/WindowsPowerShell/v1.0/powershell.exe"
	)
	var script: String = "$Handle = %d\n%s" % [handle, QUESTION]
	_pid = OS.create_process(
		shell,
		[
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			Marshalls.raw_to_base64(script.to_utf16_buffer()),
		]
	)
	if _pid <= 0:
		return "PowerShell could not be started from %s" % shell
	_began_ms = Time.get_ticks_msec()
	return ""


func over() -> bool:
	return not OS.is_process_running(_pid) or Time.get_ticks_msec() - _began_ms > WAIT_MS


func outcome() -> String:
	if OS.is_process_running(_pid):
		var _killed: Error = OS.kill(_pid)
		return "%s: UI Automation did not answer within %.0f s" % [UNASKED, WAIT_MS / 1000.0]
	var code: int = OS.get_process_exit_code(_pid)
	if code != 0:
		return "%s: the UI Automation client exited with code %d" % [UNASKED, code]
	return "%s in %d ms" % [ASKED, Time.get_ticks_msec() - _began_ms]
