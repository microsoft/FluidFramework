//! Verifies the result rows that consumers read from the benchmark executable.

use sea_benchmarks::{BenchmarkResult, MeasurementBoundary, SCHEMA_VERSION};
use std::process::Command;

#[test]
fn measured_rows_exclude_warmups_and_identify_the_timed_boundary() {
    for (backend, boundary) in [
        ("memory", MeasurementBoundary::Storage),
        ("compression", MeasurementBoundary::SequencedSession),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_sea-benchmarks"))
            .args([
                "measure",
                "--backend",
                backend,
                "--records",
                "3",
                "--fixture",
                "snapshot",
                "--snapshot-frequency",
                "2",
                "--warmups",
                "1",
                "--repetitions",
                "2",
            ])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8(output.stdout).unwrap();
        let rows: Vec<BenchmarkResult> = stdout
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(rows.len(), 2);
        for (repetition, row) in (1..=2).zip(rows) {
            assert_eq!(row.schema_version, SCHEMA_VERSION);
            assert_eq!(row.repetition, repetition);
            assert_eq!(row.measurement_boundary, boundary);
            assert_eq!(row.workload.warmup_repetitions, 1);
            assert_eq!(row.measurements.commit_latency_microseconds.samples, 3);
            assert_eq!(row.measurements.finite_read_records, 3);
            assert_eq!(row.measurements.logical_payload_bytes, 24);
            assert!(row.measurements.snapshot_publish_microseconds.is_some());
            assert_eq!(
                row.measurements.recovery_microseconds.is_some(),
                backend == "compression"
            );
            assert_eq!(
                row.measurements.persisted_bytes.is_some(),
                backend == "compression"
            );
        }
    }
}
