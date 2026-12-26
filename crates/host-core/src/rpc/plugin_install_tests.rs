use super::{handle_request, AppState, JsonRpcError};
use crate::plugins::{make_zip, sha256_hex};
use serde_json::{json, Value};
use std::{fs, path::Path, sync::Arc};
use tokio::sync::{mpsc, Mutex};

type State = Arc<Mutex<AppState>>;

fn open(dir: &Path) -> State {
    let mut state = AppState::open(dir).unwrap();
    state.handshook = true;
    Arc::new(Mutex::new(state))
}

async fn call(state: &State, method: &str, args: Value) -> Result<Value, JsonRpcError> {
    handle_request(state.clone(), method, args, mpsc::unbounded_channel().0).await
}

fn fixture(path: &Path) -> Value {
    let manifest = json!({
        "schemaVersion":1, "id":"review.example", "version":"1.2.3", "name":"Review",
        "main":"main.js", "permissions":["session.read.all", "session.read.history",
            "session.update.all", "session.delete.all", "projects.read", "session.autoTitle",
            "session.artifacts.read", "session.artifacts.preview"]
    });
    fs::create_dir_all(path).unwrap();
    fs::write(path.join("manifest.json"), manifest.to_string()).unwrap();
    fs::write(path.join("main.js"), "// not review metadata").unwrap();
    manifest
}

#[tokio::test]
async fn plugin_session_dev_permissions_survive_restart_without_widening_scope() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("dev");
    let manifest = fixture(&path);
    let state = open(dir.path());
    let registry = state.lock().await.plugins.registry_path();
    let before = fs::read(&registry).unwrap();
    let load = "plugins.loadDev";
    for input in [
        json!({"path":path}),
        json!({"path":path,"grantedPermissions":["session.read.history"]}),
        json!({"path":path,"grantedPermissions":["session.read.history","session.update.all","session.delete.all"]}),
        json!({"path":path,"grantedPermissions":["projects.read"]}),
        json!({"path":path,"grantedPermissions":["session.autoTitle"]}),
        json!({"path":path,"grantedPermissions":["session.read.all","session.read.history",
            "session.update.all","session.delete.all","projects.read"]}),
    ] {
        let err = call(&state, load, input).await.unwrap_err();
        assert_eq!(err.data.unwrap()["errorCode"], "PLUGIN_PERMISSION_DENIED");
        assert_eq!(fs::read(&registry).unwrap(), before);
    }
    for missing in [
        "session.autoTitle",
        "session.artifacts.read",
        "session.artifacts.preview",
    ] {
        let mut grants = manifest["permissions"].clone();
        grants.as_array_mut().unwrap().retain(|p| p != missing);
        let input = json!({"path":path, "grantedPermissions":grants});
        let err = call(&state, load, input).await.unwrap_err();
        assert_eq!(err.data.unwrap()["errorCode"], "PLUGIN_PERMISSION_DENIED");
        assert_eq!(fs::read(&registry).unwrap(), before);
    }
    let approved = json!({"path":path, "grantedPermissions":manifest["permissions"]});
    let dev = call(&state, load, approved.clone()).await.unwrap();
    assert_eq!(dev["plugin"]["permissions"], manifest["permissions"]);
    let scope = json!({"mode":"projects", "projects":["/work/api"]});
    call(
        &state,
        "plugins.setScope",
        json!({"id":manifest["id"], "scope":scope}),
    )
    .await
    .unwrap();
    drop(state);
    let state = open(dir.path());
    let registered = call(
        &state,
        "plugins.getPermissions",
        json!({"id":manifest["id"]}),
    )
    .await
    .unwrap();
    assert_eq!(registered["permissions"], manifest["permissions"]);
    let dev = call(&state, load, approved).await.unwrap();
    assert_eq!(dev["plugin"]["scope"], scope);
    let mut st = state.lock().await;
    let bundled = dir.path().join("bundled");
    let mut shipped = fixture(&bundled);
    shipped["id"] = json!("review.bundled");
    fs::write(bundled.join("manifest.json"), shipped.to_string()).unwrap();
    st.plugins.sync_builtin(Some(&bundled)).unwrap();
    st.plugins.reload_from_disk().unwrap();
    assert_eq!(
        st.plugins.get("review.bundled").unwrap().permissions,
        ["session.read.all"]
    );
}

#[tokio::test]
async fn plugin_session_local_permissions_require_matching_read_only_review() {
    for (method, archive) in [
        ("plugins.installFromPath", false),
        ("plugins.installFromPackage", true),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("source");
        let manifest = fixture(&root);
        let state = open(dir.path());
        let registry = state.lock().await.plugins.registry_path();
        let before = fs::read(&registry).unwrap();
        let cache = dir.path().join("plugins/cache/download");
        fs::remove_dir(&cache).unwrap();
        let mut expected = json!({"id":manifest["id"],"version":manifest["version"],"permissions":manifest["permissions"]});
        let path = if archive {
            let path = dir.path().join("plugin.piplug");
            let bytes = make_zip(&[
                ("nested/manifest.json", manifest.to_string().as_bytes()),
                ("nested/main.js", b"// private"),
            ]);
            expected["shasum"] = json!(sha256_hex(&bytes));
            fs::write(&path, bytes).unwrap();
            path
        } else {
            root
        };
        let review = call(&state, method, json!({"path":path,"reviewOnly":true}))
            .await
            .unwrap();
        assert_eq!(review, json!({"review":expected}));
        assert!(!cache.exists());
        assert_eq!(fs::read(&registry).unwrap(), before);
        let mut approved = json!({"path":path,"grantedPermissions":expected["permissions"],"expectedPluginId":expected["id"],"expectedVersion":expected["version"]});
        if archive {
            approved["expectedShasum"] = expected["shasum"].clone();
        }
        for (field, wrong) in [
            ("grantedPermissions", json!(["session.read.history"])),
            ("expectedPluginId", json!("another.plugin")),
            ("expectedVersion", json!("2.0.0")),
            ("expectedShasum", json!("bad")),
        ] {
            if !archive && field == "expectedShasum" {
                continue;
            }
            let mut invalid = approved.clone();
            invalid[field] = wrong;
            assert!(call(&state, method, invalid.clone()).await.is_err());
            invalid.as_object_mut().unwrap().remove(field);
            assert!(call(&state, method, invalid).await.is_err());
            assert_eq!(fs::read(&registry).unwrap(), before);
            assert!(!state
                .lock()
                .await
                .plugins
                .installed_dir("review.example")
                .exists());
        }
        let installed = call(&state, method, approved).await.unwrap();
        assert_eq!(
            installed["result"]["plugin"]["permissions"],
            expected["permissions"]
        );
    }
}
