//! asyncio bridge whose native completion threads never run inside a finalizing
//! interpreter.
//!
//! A native future is resolved from a Tokio blocking thread that takes the GIL and
//! schedules the result on the event loop. The awaiting coroutine can resume, and the
//! main thread can return from `asyncio.run` and start interpreter finalization, before
//! that thread has left the interpreter. A thread that is still inside, or re-enters,
//! a finalizing interpreter kills the process with SIGSEGV or SIGABRT and no Python
//! output. `pyo3_async_runtimes::future_into_py` has exactly this window, so the binding
//! owns its completion path instead: completions pass through a gate that an `atexit`
//! hook closes and drains before finalization tears down thread states. After the gate
//! closes, a completion is dropped, so an await issued by an `atexit` hook that runs
//! after this one (registered before the module was imported) never completes.
use std::{
    future::Future,
    sync::{Condvar, Mutex, MutexGuard, OnceLock, PoisonError},
};

use pyo3::{prelude::*, IntoPyObjectExt};
use ytm_core::CancellationToken;

struct Gate {
    closed: bool,
    inside: usize,
}

static GATE: Mutex<Gate> = Mutex::new(Gate {
    closed: false,
    inside: 0,
});
static LEFT: Condvar = Condvar::new();
/// The process that owns the gate. A forked child inherits the counters, and possibly
/// the lock, from completion threads that do not exist in the child.
static OWNER: OnceLock<u32> = OnceLock::new();

/// Record the owning process; call once at module initialization.
pub(crate) fn install() {
    OWNER.get_or_init(std::process::id);
}

fn gate() -> MutexGuard<'static, Gate> {
    // Only counters live under this lock; recover them after any poisoning panic.
    GATE.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A completion thread's permission to enter the interpreter.
struct Entry;

impl Entry {
    fn enter() -> Option<Self> {
        let mut gate = gate();
        if gate.closed {
            return None;
        }
        gate.inside += 1;
        Some(Self)
    }
}

impl Drop for Entry {
    fn drop(&mut self) {
        let mut gate = gate();
        gate.inside -= 1;
        if gate.inside == 0 {
            LEFT.notify_all();
        }
    }
}

/// `atexit` hook: refuse new completions and wait for in-flight ones to leave Python.
#[pyfunction]
pub(crate) fn close_completion_gate(py: Python<'_>) {
    // The runtime's threads do not survive fork, so a child has nothing to drain.
    if OWNER.get() != Some(&std::process::id()) {
        return;
    }
    // Release the GIL so in-flight completions can finish and drop their entries.
    py.detach(|| {
        let mut gate = gate();
        gate.closed = true;
        while gate.inside != 0 {
            gate = LEFT.wait(gate).unwrap_or_else(PoisonError::into_inner);
        }
    });
}

/// Run `future` on the shared Tokio runtime and return an asyncio future for its result.
///
/// Cancelling the asyncio future drops the native future. The native future must not
/// panic; callers contain panics with `panic_boundary::catch_future`.
pub(crate) fn future_into_py<'py, F, T>(py: Python<'py>, future: F) -> PyResult<Bound<'py, PyAny>>
where
    F: Future<Output = PyResult<T>> + Send + 'static,
    T: for<'a> IntoPyObject<'a> + Send + 'static,
{
    let event_loop = py.import("asyncio")?.call_method0("get_running_loop")?;
    let awaitable = event_loop.call_method0("create_future")?;
    let cancellation = CancellationToken::new();
    awaitable.call_method1("add_done_callback", (CancelOnDone(cancellation.clone()),))?;
    let completion = Completion {
        event_loop: event_loop.unbind(),
        awaitable: awaitable.clone().unbind(),
    };
    pyo3_async_runtimes::tokio::get_runtime().spawn(async move {
        let result = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return,
            result = future => result,
        };
        // Taking the GIL on a runtime worker could stall unrelated native tasks.
        tokio::task::spawn_blocking(move || completion.complete(result));
    });
    Ok(awaitable)
}

struct Completion {
    event_loop: Py<PyAny>,
    awaitable: Py<PyAny>,
}

impl Completion {
    fn complete<T>(self, result: PyResult<T>)
    where
        T: for<'a> IntoPyObject<'a>,
    {
        let Some(_entry) = Entry::enter() else {
            return;
        };
        // `self` moves into the closure, so every Python reference is released while
        // the GIL is held and before `_entry` lets finalization proceed.
        Python::attach(move |py| {
            let (method, value) = match result.and_then(|value| value.into_py_any(py)) {
                Ok(value) => ("set_result", value),
                Err(error) => ("set_exception", error.into_value(py).into_any()),
            };
            // A closed loop has no waiter left, so a scheduling failure needs no report.
            let _ = self.awaitable.bind(py).getattr(method).and_then(|setter| {
                self.event_loop.call_method1(
                    py,
                    "call_soon_threadsafe",
                    (Resolve, self.awaitable.clone_ref(py), setter, value),
                )
            });
        });
    }
}

/// Runs on the loop thread; the caller may have cancelled the future meanwhile.
#[pyclass]
struct Resolve;

#[pymethods]
impl Resolve {
    fn __call__(
        &self,
        awaitable: &Bound<'_, PyAny>,
        setter: &Bound<'_, PyAny>,
        value: &Bound<'_, PyAny>,
    ) -> PyResult<()> {
        if !awaitable.call_method0("done")?.is_truthy()? {
            setter.call1((value,))?;
        }
        Ok(())
    }
}

#[pyclass]
struct CancelOnDone(CancellationToken);

#[pymethods]
impl CancelOnDone {
    fn __call__(&self, awaitable: &Bound<'_, PyAny>) -> PyResult<()> {
        if awaitable.call_method0("cancelled")?.is_truthy()? {
            self.0.cancel();
        }
        Ok(())
    }
}
