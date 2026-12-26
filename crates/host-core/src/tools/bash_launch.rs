use super::*;
use crate::session_artifacts::Outcome;

/// A managed process retains its launch turn's capture after the start RPC returns.
pub(super) async fn spawn_bash_runner(
    config: &ToolRunnerStartConfig,
    options: &mut BashExecutionOptions,
    stop: Option<&watch::Receiver<bool>>,
) -> Result<SpawnedToolRunner, (String, String)> {
    let mut capture = options.artifact_capture.take();
    let directory = match &mut capture {
        Some(capture) => capture.prepare(&options.command_shell_id).await,
        None => None,
    };
    // Cancellation or host shutdown can race output directory preparation.
    if stop.is_some_and(|rx| *rx.borrow())
        || options.cancellation.as_ref().is_some_and(|rx| *rx.borrow())
    {
        let message = if stop.is_some() {
            "Process start cancelled"
        } else {
            "bash aborted"
        };
        return Err(("TOOL_ABORTED".into(), message.into()));
    }
    let mut runner = spawn_tool_runner(config, directory.as_deref()).await?;
    if directory.is_some() {
        runner.artifact_capture = capture;
    }
    Ok(runner)
}

fn bash_outcome(result: &Result<Value, (String, String)>) -> Outcome {
    match result {
        Ok(value) if value["exitCode"] == 0 => Outcome::Completed,
        Err((code, _)) if code == "TOOL_TIMEOUT" || code == "TOOL_ABORTED" => Outcome::Stopped,
        _ => Outcome::Failed,
    }
}

pub(super) async fn tool_bash(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    args: &Value,
    mut options: BashExecutionOptions,
) -> Result<Value, (String, String)> {
    let timeout_ms = options.timeout_ms.unwrap_or(DEFAULT_BASH_TIMEOUT_MS);
    validate_bash_timeout_ms(timeout_ms)?;
    let root = require_workspace(workspace)?;
    let command = args
        .get("command")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ("INVALID_ARGUMENT".into(), "command required".into()))?;

    let resolved = shell::resolve_shell(&options.command_shell_id)
        .map_err(|message| ("SHELL_NOT_FOUND".to_string(), message))?;
    let invocation = shell::build_invocation_for_platform(
        shell::current_platform(),
        &options.command_shell_id,
        resolved.program,
        command,
    )
    .map_err(|message| {
        let code = if message.contains("NUL") || message.contains("too long") {
            "INVALID_ARGUMENT"
        } else {
            "SHELL_NOT_FOUND"
        };
        (code.into(), message)
    })?;

    let config = ToolRunnerStartConfig {
        program: invocation.program,
        args: invocation.args,
        workspace: root.to_path_buf(),
        scratch_dir: scratch.map(Path::to_path_buf),
        env_path: shell::user_login_path().map(str::to_string),
    };
    let mut runner = spawn_bash_runner(&config, &mut options, None).await?;
    let capture = runner.artifact_capture.take();
    let result = run_foreground_bash(runner, scratch, options, timeout_ms).await;
    if let Some(capture) = capture {
        capture.finish(None, bash_outcome(&result)).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bash_capture_distinguishes_exit_failure_and_interruption() {
        let exited = |code: Option<i32>| bash_outcome(&Ok(json!({"exitCode":code})));
        assert!(matches!(exited(Some(0)), Outcome::Completed));
        assert!(matches!(exited(Some(7)), Outcome::Failed));
        assert!(matches!(exited(None), Outcome::Failed));
        let error = |code: &str| bash_outcome(&Err((code.into(), String::new())));
        assert!(matches!(error("TOOL_FAILED"), Outcome::Failed));
        assert!(matches!(error("TOOL_ABORTED"), Outcome::Stopped));
        assert!(matches!(error("TOOL_TIMEOUT"), Outcome::Stopped));
    }

    #[tokio::test]
    async fn output_directory_is_scoped_to_the_prepared_runner() {
        let dir = tempfile::tempdir().unwrap();
        let shell = shell::default_shell_id();
        #[cfg(windows)]
        let command = "[Console]::Out.Write([string]$env:PI_OUTPUT_DIR)";
        #[cfg(not(windows))]
        let command = r#"printf '%s' "${PI_OUTPUT_DIR-}""#;
        let invocation = shell::build_invocation_for_platform(
            shell::current_platform(),
            shell,
            shell::resolve_shell(shell).unwrap().program,
            command,
        )
        .unwrap();
        let config = ToolRunnerStartConfig {
            program: invocation.program,
            args: invocation.args,
            workspace: dir.path().to_owned(),
            scratch_dir: None,
            env_path: None,
        };
        let output = dir.path().join("output with spaces");
        let runner = spawn_tool_runner(&config, output.to_str()).await.unwrap();
        let options = BashExecutionOptions::local(shell.into(), None);
        let result = run_foreground_bash(runner, None, options, 15_000)
            .await
            .unwrap();
        assert_eq!(result["stdout"].as_str(), output.to_str());
        let local = execute_tool(
            Some(dir.path()),
            None,
            "Bash",
            &json!({"command":command}),
            15_000,
        )
        .await;
        assert!(local.ok, "{local:?}");
        assert_eq!(local.content["stdout"], "");
    }
}
