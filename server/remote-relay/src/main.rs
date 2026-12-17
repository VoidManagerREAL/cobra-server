use std::net::SocketAddr;

use voidmanager_remote_relay::{RelaySettings, Switchboard, serve};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> std::io::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        .init();

    // RELAY_BIND, else the PORT a host like Render, Railway or Replit gives, else 8788.
    let bind = std::env::var("RELAY_BIND").or_else(|_| std::env::var("PORT").map(|p| format!("0.0.0.0:{p}"))).unwrap_or_else(|_| "0.0.0.0:8788".into());
    let addr: SocketAddr = bind.parse().expect("RELAY_BIND must be host:port (e.g. 0.0.0.0:8788)");
    serve(addr, Switchboard::with_config(RelaySettings::from_environment())).await
}
