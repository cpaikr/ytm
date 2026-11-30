#[cfg(all(feature = "judge-fixtures", not(debug_assertions)))]
compile_error!("the judge-fixtures transport cannot be compiled into a release artifact");

mod bridge;
mod panic_boundary;
use pyo3::{exceptions::PyRuntimeError, prelude::*};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    panic::AssertUnwindSafe,
    sync::{Arc, Condvar, Mutex, MutexGuard},
};
use tokio::sync::Notify;
use ytm_core::{
    BaseDate, CancellationToken, KindSelector, KindsInput, LookbackDays, MatrixInput,
    RetrievalOptions, RetrievalProgress, TreasuryService, YtmError, YtmService,
};

#[derive(Default)]
struct State {
    closed: bool,
    active: usize,
    service: Option<Arc<YtmService>>,
}

#[derive(Default)]
struct Inner {
    state: Mutex<State>,
    drained: Condvar,
    changed: Notify,
    serial: tokio::sync::Mutex<()>,
    cancellation: CancellationToken,
}

impl Inner {
    fn state(&self) -> MutexGuard<'_, State> {
        // No user code runs under this lock. After a caught initialization panic,
        // recover the state so close can still cancel and release resources.
        self.state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn close(&self) {
        self.cancellation.cancel();
        let mut state = self.state();
        state.closed = true;
        if state.active == 0 {
            state.service = None;
        }
    }

    fn begin(self: &Arc<Self>) -> Result<Call, Value> {
        let mut state = self.state();
        if state.closed {
            return Err(local_error("client_closed", "Client is closed."));
        }
        if state.service.is_none() {
            state.service = Some(Arc::new(service().map_err(|e| json!(e.details))?));
        }
        let service = state.service.as_ref().expect("service initialized").clone();
        state.active += 1;
        Ok(Call {
            service,
            cancellation: self.cancellation.child_token(),
            _registration: Registration(self.clone()),
        })
    }
}

struct Call {
    service: Arc<YtmService>,
    cancellation: CancellationToken,
    // Dropped last: cleanup waiters observe the service reference released.
    _registration: Registration,
}

impl Drop for Call {
    fn drop(&mut self) {
        self.cancellation.cancel();
    }
}

struct Registration(Arc<Inner>);

impl Drop for Registration {
    fn drop(&mut self) {
        let mut state = self.0.state();
        state.active -= 1;
        if state.active == 0 {
            if state.closed {
                state.service = None;
            }
            self.0.drained.notify_all();
            self.0.changed.notify_waiters();
        }
    }
}

#[pyclass]
struct NativeProgress {
    progress: RetrievalProgress,
    cancellation: CancellationToken,
}

#[pymethods]
impl NativeProgress {
    #[new]
    fn new() -> Self {
        Self {
            progress: RetrievalProgress::new(),
            cancellation: CancellationToken::new(),
        }
    }
    fn snapshot(&self) -> PyResult<String> {
        serde_json::to_string(&self.progress.snapshot())
            .map_err(|_| PyRuntimeError::new_err("Progress serialization failed."))
    }
    fn cancel(&self) {
        self.cancellation.cancel();
    }
}

#[derive(Clone)]
struct Observation {
    progress: RetrievalProgress,
    cancellation: CancellationToken,
}

impl Observation {
    fn from_python(progress: Option<PyRef<'_, NativeProgress>>) -> Self {
        match progress {
            Some(value) => Self {
                progress: value.progress.clone(),
                cancellation: value.cancellation.clone(),
            },
            None => Self {
                progress: RetrievalProgress::new(),
                cancellation: CancellationToken::new(),
            },
        }
    }
}

#[pyclass]
struct NativeClient {
    inner: Arc<Inner>,
}

impl Drop for NativeClient {
    fn drop(&mut self) {
        self.inner.close();
    }
}

#[pymethods]
impl NativeClient {
    #[new]
    fn new() -> Self {
        Self {
            inner: Arc::new(Inner::default()),
        }
    }

    #[pyo3(signature = (operation, input, timeout_json=None, policy_json=None, progress=None))]
    fn run_sync(
        &self,
        py: Python<'_>,
        operation: String,
        input: String,
        timeout_json: Option<String>,
        policy_json: Option<String>,
        progress: Option<PyRef<'_, NativeProgress>>,
    ) -> String {
        let inner = self.inner.clone();
        let observation = Observation::from_python(progress);
        py.detach(move || {
            match panic_boundary::catch(AssertUnwindSafe(|| {
                pyo3_async_runtimes::tokio::get_runtime().block_on(run(
                    inner,
                    operation,
                    input,
                    timeout_json,
                    policy_json,
                    observation,
                ))
            })) {
                Ok(value) => value,
                Err(_) => defect(),
            }
        })
    }

    #[pyo3(signature = (operation, input, timeout_json=None, policy_json=None, progress=None))]
    fn run_async<'py>(
        &self,
        py: Python<'py>,
        operation: String,
        input: String,
        timeout_json: Option<String>,
        policy_json: Option<String>,
        progress: Option<PyRef<'_, NativeProgress>>,
    ) -> PyResult<Bound<'py, PyAny>> {
        let inner = self.inner.clone();
        let observation = Observation::from_python(progress);
        panic_boundary::catch(AssertUnwindSafe(|| {
            bridge::future_into_py(py, async move {
                Ok(
                    match panic_boundary::catch_future(run(
                        inner,
                        operation,
                        input,
                        timeout_json,
                        policy_json,
                        observation,
                    ))
                    .await
                    {
                        Ok(value) => value,
                        Err(_) => defect(),
                    },
                )
            })
        }))
        .unwrap_or_else(|_| Err(PyRuntimeError::new_err("Native operation failed.")))
    }

    fn close_sync(&self, py: Python<'_>) -> PyResult<()> {
        let inner = self.inner.clone();
        py.detach(move || {
            panic_boundary::catch(AssertUnwindSafe(|| {
                inner.close();
                let mut state = inner.state();
                while state.active != 0 {
                    state = inner.drained.wait(state).unwrap_or_else(|e| e.into_inner());
                }
            }))
            .map_err(|_| PyRuntimeError::new_err("Native cleanup failed."))
        })
    }

    fn close_async<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyAny>> {
        let inner = self.inner.clone();
        // Closure takes effect even if the caller cancels the cleanup awaitable.
        panic_boundary::catch(AssertUnwindSafe(|| {
            inner.close();
            bridge::future_into_py(py, async move {
                panic_boundary::catch_future(async move {
                    loop {
                        let notified = inner.changed.notified();
                        tokio::pin!(notified);
                        notified.as_mut().enable();
                        if inner.state().active == 0 {
                            break;
                        }
                        notified.await;
                    }
                })
                .await
                .map_err(|_| PyRuntimeError::new_err("Native cleanup failed."))
            })
        }))
        .unwrap_or_else(|_| Err(PyRuntimeError::new_err("Native cleanup failed.")))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    base_date: Option<String>,
    kind: Option<Value>,
    fallback: Option<String>,
    lookback_days: Option<Value>,
}

enum Operation {
    History(ytm_core::HistoryInput),
    Treasury(ytm_core::TreasuryCurveInput),
    Matrix(MatrixInput),
    Kinds(KindsInput),
}

fn parse(operation: &str, input: &str) -> Result<Operation, YtmError> {
    if operation == "treasury" {
        let request: ytm_core::TreasuryCurveRequest = serde_json::from_str(input)
            .map_err(|_| invalid(operation, "input", "Invalid treasury input shape."))?;
        return Ok(Operation::Treasury(request.try_into()?));
    }
    if operation == "history" {
        let request: ytm_core::HistoryRequest = serde_json::from_str(input)
            .map_err(|_| invalid(operation, "input", "Invalid history input shape."))?;
        return Ok(Operation::History(request.try_into()?));
    }
    let input: Input = serde_json::from_str(input)
        .map_err(|_| invalid(operation, "input", "Invalid input shape."))?;
    let date: Option<BaseDate> = input
        .base_date
        .map(|date| {
            date.parse()
                .map_err(|_| invalid(operation, "base_date", "Invalid calendar date."))
        })
        .transpose()?;
    match operation {
        "kinds" => {
            for (parameter, supplied) in [
                ("kind", input.kind.is_some()),
                ("fallback", input.fallback.is_some()),
                ("lookback_days", input.lookback_days.is_some()),
            ] {
                if supplied {
                    return Err(invalid(
                        operation,
                        parameter,
                        "Parameter is not supported by kinds.",
                    ));
                }
            }
            Ok(Operation::Kinds(
                date.map(KindsInput::for_date).unwrap_or_default(),
            ))
        }
        "matrix" => {
            let date =
                date.ok_or_else(|| invalid(operation, "base_date", "A base date is required."))?;
            let kind = match input.kind {
                Some(Value::String(value)) => value,
                Some(Value::Number(value)) if value.is_i64() || value.is_u64() => value.to_string(),
                _ => {
                    return Err(invalid(
                        operation,
                        "kind",
                        "Kind must be a string or integer code.",
                    ))
                }
            };
            let kind = KindSelector::new(kind)
                .map_err(|_| invalid(operation, "kind", "Kind must be nonempty."))?;
            let result = match input.fallback.as_deref().unwrap_or("exact") {
                "exact" if input.lookback_days.is_none() => MatrixInput::new(date, kind),
                "previous-available" => {
                    let days = match input.lookback_days {
                        None => LookbackDays::default(),
                        Some(value) => value
                            .as_u64()
                            .and_then(|v| u8::try_from(v).ok())
                            .and_then(|v| LookbackDays::new(v).ok())
                            .ok_or_else(|| {
                                invalid(
                                    operation,
                                    "lookback_days",
                                    "Lookback days must be an integer from 1 to 31.",
                                )
                            })?,
                    };
                    MatrixInput::previous_available(date, kind, days)
                }
                "exact" => {
                    return Err(invalid(
                        operation,
                        "lookback_days",
                        "Lookback days requires previous-available fallback.",
                    ))
                }
                _ => {
                    return Err(invalid(
                        operation,
                        "fallback",
                        "Fallback must be exact or previous-available.",
                    ))
                }
            };
            Ok(Operation::Matrix(result))
        }
        _ => Err(invalid(operation, "operation", "Unsupported operation.")),
    }
}

async fn run(
    inner: Arc<Inner>,
    operation: String,
    input: String,
    timeout_json: Option<String>,
    policy_json: Option<String>,
    observation: Observation,
) -> String {
    let result = async {
        if inner.state().closed { return Err(local_error("client_closed", "Client is closed.")); }
        let parsed = parse(&operation, &input).map_err(|e| json!(e.details))?;
        let mut options = retrieval_options(&operation, timeout_json.as_deref()).map_err(|e| json!(e.details))?;
        if let Some(encoded) = policy_json {
            let (retries, base, maximum, interval): (u8, u64, u64, u64) = serde_json::from_str(&encoded).map_err(|_| json!(invalid(&operation, "request_policy", "Expected bounded integer retry and millisecond settings.").details))?;
            options = options.with_request_policy(retries, std::time::Duration::from_millis(base), std::time::Duration::from_millis(maximum), std::time::Duration::from_millis(interval)).map_err(|e| json!(e.details))?;
        }
        options = options.with_progress(observation.progress.clone());
        let operation = parsed;
        let call = inner.begin()?;
        let _serial = tokio::select! {
            biased;
            _ = call.cancellation.cancelled() => return Err(local_error("request_cancelled", "Request was cancelled.")),
            _ = observation.cancellation.cancelled() => return Err(local_error("request_cancelled", "Request was cancelled.")),
            guard = inner.serial.lock() => guard,
        };
        #[cfg(feature = "judge-fixtures")]
        if std::env::var_os("YTM_PYTHON_JUDGE_PANIC").is_some() { panic!("injected binding defect"); }
        let retrieval = async { match operation {
            Operation::History(input) => call.service.history_with_options_and_cancellation(input, options, call.cancellation.clone()).await
                .and_then(|v| serde_json::to_value(v).map_err(|_| YtmError::defect())),
            Operation::Matrix(input) => call.service.matrix_with_options_and_cancellation(input, options, call.cancellation.clone()).await
                .and_then(|v| serde_json::to_value(v).map_err(|_| YtmError::defect())),
            Operation::Kinds(input) => call.service.kinds_with_options_and_cancellation(input, options, call.cancellation.clone()).await
                .and_then(|v| serde_json::to_value(v).map_err(|_| YtmError::defect())),
            Operation::Treasury(input) => treasury_service()?.curve_with_options_and_cancellation(input, options, call.cancellation.clone()).await
                .and_then(|v| serde_json::to_value(v).map_err(|_| YtmError::defect())),
        } };
        tokio::pin!(retrieval);
        let result = tokio::select! {
            biased;
            _ = observation.cancellation.cancelled() => {
                call.cancellation.cancel();
                retrieval.await
            }
            result = &mut retrieval => result,
        };
        if call.cancellation.is_cancelled() {
            return Err(cancellation_details(result));
        }
        result.map_err(|e| json!(e.details))
    }.await;
    match result {
        Ok(value) => json!({"ok": true, "value": value}).to_string(),
        Err(error) => json!({"ok": false, "error": error}).to_string(),
    }
}

fn retrieval_options(operation: &str, encoded: Option<&str>) -> Result<RetrievalOptions, YtmError> {
    let Some(encoded) = encoded else {
        return Ok(RetrievalOptions::default());
    };
    let invalid = || {
        invalid(
            operation,
            "operation_timeout_seconds",
            "operation_timeout_seconds must be a positive integer representable by the core clock.",
        )
    };
    let seconds = serde_json::from_str::<Value>(encoded)
        .ok()
        .and_then(|value| value.as_u64())
        .ok_or_else(invalid)?;
    RetrievalOptions::new(std::time::Duration::from_secs(seconds)).map_err(|_| invalid())
}

fn invalid(operation: &str, parameter: &str, reason: &str) -> YtmError {
    YtmError::invalid_parameter(operation, parameter, reason, Value::Null)
}
// Close can win after core success; keep the completed retrieval counters while
// preserving cancellation identity and all-or-error publication.
fn cancellation_details(result: Result<Value, YtmError>) -> Value {
    let mut details = match result {
        Err(error) => json!(error.details),
        Ok(value) => {
            let mut details = local_error("request_cancelled", "Request was cancelled.");
            if let Some(statistics) = value.get("statistics") {
                details["statistics"] = statistics.clone();
            }
            details
        }
    };
    details["code"] = json!("request_cancelled");
    details["reason"] = json!("Request was cancelled.");
    details["retryable"] = json!(false);
    details["recoverable"] = json!(false);
    if let Some(retry) = details.get_mut("retry") {
        retry["stopReason"] = json!("cancellation");
    }
    details
}

fn local_error(code: &str, reason: &str) -> Value {
    json!({"code":code,"reason":reason,"retryable":false,"recoverable":false})
}
fn defect() -> String {
    json!({"ok":false,"error":YtmError::defect().details}).to_string()
}
fn treasury_service() -> Result<TreasuryService, YtmError> {
    #[cfg(feature = "judge-fixtures")]
    if let Some(transport) = ytm_core::judge::FixtureTransport::treasury_from_env()? {
        return Ok(TreasuryService::with_shared_transport(transport));
    }
    TreasuryService::new()
}

fn service() -> Result<YtmService, YtmError> {
    #[cfg(feature = "judge-fixtures")]
    if let Some(transport) = ytm_core::judge::FixtureTransport::from_env()? {
        return Ok(YtmService::with_shared_transport(transport));
    }
    YtmService::new()
}

#[pymodule]
fn _native(module: &Bound<'_, PyModule>) -> PyResult<()> {
    panic_boundary::install();
    // Runs before finalization tears down thread states; see `bridge`.
    bridge::install();
    module.py().import("atexit")?.call_method1(
        "register",
        (wrap_pyfunction!(bridge::close_completion_gate, module)?,),
    )?;
    module.add_class::<NativeClient>()?;
    module.add_class::<NativeProgress>()?;
    module.add("__version__", env!("CARGO_PKG_VERSION"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_after_success_keeps_final_counters_without_publishing_data() {
        let statistics = json!({"physicalAttemptCount": 7, "retryCount": 2, "finished": true});
        let details = cancellation_details(Ok(json!({
            "statistics": statistics, "entries": ["completed private data"]
        })));
        assert_eq!(details["code"], "request_cancelled");
        assert_eq!(details["statistics"], statistics);
        assert_eq!(details["retryable"], false);
        assert!(details.get("entries").is_none());
    }

    #[test]
    fn kinds_reports_each_unsupported_matrix_parameter() {
        for (parameter, value) in [
            ("kind", json!(10)),
            ("fallback", json!("exact")),
            ("lookback_days", json!(2)),
        ] {
            let input = json!({parameter: value}).to_string();
            let error = parse("kinds", &input)
                .err()
                .expect("matrix-only field rejected");
            assert_eq!(error.details.code, "invalid_parameter");
            assert_eq!(error.details.parameter.as_deref(), Some(parameter));
        }
    }
}

#[cfg(test)]
mod retrieval_option_tests {
    use super::*;
    #[test]
    fn defaults_and_integer_shapes_match_core() {
        assert_eq!(
            retrieval_options("history", None)
                .unwrap()
                .operation_timeout(),
            RetrievalOptions::default().operation_timeout()
        );
        assert_eq!(
            retrieval_options("history", Some("1"))
                .unwrap()
                .operation_timeout(),
            std::time::Duration::from_secs(1)
        );
        for value in [
            "0",
            "-1",
            "1.5",
            "true",
            "null",
            "{}",
            "[]",
            "18446744073709551616",
        ] {
            assert_eq!(
                retrieval_options("history", Some(value))
                    .unwrap_err()
                    .details
                    .parameter
                    .as_deref(),
                Some("operation_timeout_seconds")
            );
        }
    }
}
