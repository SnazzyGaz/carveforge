//! `cnc-verify job.json [report.json]` — runs the independent checker on a job package and prints the report.
//! Exit code 0 = pass, 1 = fail, 2 = bad input.

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let Some(path) = args.get(1) else {
        eprintln!("usage: cnc-verify <job.json> [report.json]");
        std::process::exit(2);
    };
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("cannot read {}: {}", path, e);
            std::process::exit(2);
        }
    };
    let job: cnc_verify::VerifyJob = match serde_json::from_str(&text) {
        Ok(j) => j,
        Err(e) => {
            eprintln!("invalid job JSON: {}", e);
            std::process::exit(2);
        }
    };
    let report = cnc_verify::verify(&job);
    let json = serde_json::to_string_pretty(&report).expect("serialize report");
    if let Some(out) = args.get(2) {
        std::fs::write(out, &json).expect("write report");
    }
    // Ignore write errors (e.g. output piped into `head`): the exit code carries the result.
    use std::io::Write;
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{}", report.summary);
    for f in report.findings.iter().take(12) {
        let _ = writeln!(out, "  [{}] line {}: {}", f.kind, f.line, f.message);
    }
    std::process::exit(if report.passed { 0 } else { 1 });
}
