//! 管理台手动通知：常驻后台轮询 account-api，展示系统通知，并在用户点击后回传 ack。
//!
//! 账号登录态和本机 UUID 直接复用 [`crate::account`]，因此主窗口关闭、只剩托盘时也能收通知。
//! 客户端只调用接收和确认接口；下发接口需要 account-api 的 admin scope，客户端 token 无权调用。

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use notify_rust::NotificationResponse;
use serde::{Deserialize, Serialize};
use tracing::{debug, warn};

use crate::account;

const POLL_INTERVAL: Duration = Duration::from_secs(20);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Deserialize)]
struct PendingResponse {
    notifications: Vec<PendingNotification>,
}

#[derive(Debug, Deserialize)]
struct PendingNotification {
    id: u64,
    title: String,
    body: String,
}

#[derive(Debug, Serialize)]
struct AckRequest<'a> {
    device_uuid: &'a str,
    ids: &'a [u64],
}

#[derive(Clone, Default)]
struct AckQueue {
    ids: Arc<Mutex<BTreeSet<u64>>>,
}

impl AckQueue {
    fn push(&self, id: u64) {
        let mut ids = self.ids.lock().unwrap_or_else(|e| e.into_inner());
        if ids.len() < 1000 {
            ids.insert(id);
        }
    }

    fn snapshot(&self) -> Vec<u64> {
        self.ids
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .copied()
            .collect()
    }

    fn remove(&self, sent: &[u64]) {
        let mut ids = self.ids.lock().unwrap_or_else(|e| e.into_inner());
        for id in sent {
            ids.remove(id);
        }
    }

    fn clear(&self) {
        self.ids.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

fn http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(REQUEST_TIMEOUT)
        .build()
        .context("can't create the notification HTTP client")
}

fn join(base: &str, path: &str) -> String {
    format!("{}{}", base.trim_end_matches('/'), path)
}

async fn load_session() -> Option<account::Session> {
    tauri::async_runtime::spawn_blocking(account::load)
        .await
        .ok()
        .flatten()
}

async fn flush_acks(
    client: &reqwest::Client,
    session: &account::Session,
    queue: &AckQueue,
) -> Result<()> {
    let ids = queue.snapshot();
    if ids.is_empty() {
        return Ok(());
    }
    let url = join(&session.base, "/notification/ack");
    let res = client
        .post(&url)
        .bearer_auth(&session.token)
        .json(&AckRequest {
            device_uuid: &session.uuid,
            ids: &ids,
        })
        .send()
        .await
        .with_context(|| format!("can't send notification acknowledgements to {url}"))?;
    if !res.status().is_success() {
        bail!(
            "notification acknowledgement returned HTTP {}",
            res.status().as_u16()
        );
    }
    queue.remove(&ids);
    debug!("acknowledged {} account notification(s)", ids.len());
    Ok(())
}

async fn pending(
    client: &reqwest::Client,
    session: &account::Session,
) -> Result<Vec<PendingNotification>> {
    let url = join(&session.base, "/notification/pending");
    let res = client
        .get(url)
        .bearer_auth(&session.token)
        .query(&[("device_uuid", session.uuid.as_str())])
        .send()
        .await
        .context("can't reach the account notification endpoint")?;
    if res.status() == reqwest::StatusCode::UNAUTHORIZED {
        bail!("account token is unauthorized");
    }
    if res.status() == reqwest::StatusCode::NOT_FOUND {
        bail!("account server does not support notifications");
    }
    if !res.status().is_success() {
        bail!(
            "account notification endpoint returned HTTP {}",
            res.status().as_u16()
        );
    }
    let result: PendingResponse = res
        .json()
        .await
        .context("invalid account notification response")?;
    Ok(result.notifications)
}

fn show_notification(notification: PendingNotification, client: reqwest::Client, queue: AckQueue) {
    let id = notification.id;
    let title = notification.title;
    let body = notification.body;
    let result = std::thread::Builder::new()
        .name(format!("notification-{id}"))
        .spawn(move || {
            let mut desktop = notify_rust::Notification::new();
            desktop.appname("Airhand").summary(&title).body(&body);
            #[cfg(all(unix, not(target_os = "macos")))]
            desktop.action("default", "");
            #[cfg(windows)]
            {
                if let Ok(exe) = std::env::current_exe()
                    && let Some(dir) = exe.parent()
                    && !dir.ends_with("target/debug")
                    && !dir.ends_with("target/release")
                {
                    desktop.app_id("app.airhand.client");
                }
            }
            let handle = match desktop.show() {
                Ok(handle) => handle,
                Err(e) => {
                    warn!("can't show account notification {id}: {e}");
                    return;
                }
            };
            debug!("showed account notification {id}");
            if let Err(e) = handle.wait_for_response(|response: &NotificationResponse| {
                let clicked = match response {
                    NotificationResponse::Default => true,
                    NotificationResponse::Action(action) if action == "default" => true,
                    _ => false,
                };
                if !clicked {
                    return;
                }
                let client = client.clone();
                let queue = queue.clone();
                tauri::async_runtime::spawn(async move {
                    let Some(session) = load_session().await else {
                        return;
                    };
                    queue.push(id);
                    if let Err(e) = flush_acks(&client, &session, &queue).await {
                        debug!("can't acknowledge account notification {id}: {e:#}");
                    }
                });
            }) {
                debug!("stopped waiting for account notification {id}: {e}");
            }
        });
    if let Err(e) = result {
        warn!("can't start the thread for account notification {id}: {e}");
    }
}

async fn run_poll_loop(client: reqwest::Client, queue: AckQueue) {
    let mut ticker = tokio::time::interval(POLL_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut last_problem: Option<String> = None;

    loop {
        ticker.tick().await;
        let Some(session) = load_session().await else {
            queue.clear();
            last_problem = None;
            continue;
        };

        if let Err(e) = flush_acks(&client, &session, &queue).await {
            debug!("can't flush account notification acknowledgements: {e:#}");
        }

        match pending(&client, &session).await {
            Ok(list) => {
                last_problem = None;
                for notification in list {
                    show_notification(notification, client.clone(), queue.clone());
                }
            }
            Err(e) => {
                let problem = format!("{e:#}");
                if last_problem.as_deref() != Some(&problem) {
                    warn!("can't receive account notifications: {problem}");
                    last_problem = Some(problem);
                }
            }
        }
    }
}

/// 注册通知点击回调，并启动后台轮询。
pub fn start() {
    #[cfg(target_os = "macos")]
    {
        let _ = notify_rust::set_application(if tauri::is_dev() {
            "com.apple.Terminal"
        } else {
            "app.airhand.client"
        });
    }

    let client = match http_client() {
        Ok(client) => client,
        Err(e) => {
            warn!("{e:#}");
            return;
        }
    };
    let queue = AckQueue::default();
    tauri::async_runtime::spawn(run_poll_loop(client, queue));
}
