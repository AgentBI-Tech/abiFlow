//! 内置平台预设目录（2026-11-30）：随应用分发，编译期嵌入，不联网、不写库。
//! 两种模板：MCP server（A 类）与 REST 桥（B 类，含 manifest 端点清单）。
//! trust 分级：official / community / self；community 由 UI 标「未做代码审计」。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CredentialField {
    pub name: String,
    pub label: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub required: bool,
    pub help: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Preset {
    pub id: String,
    pub name: String,
    pub category: String,
    pub homepage: String,
    pub trust: String,
    pub version_pinned: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transport: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    pub credentials: Vec<CredentialField>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub discovery: Option<String>,
    pub default_grant: String,
    pub notes: String,
    /// B 类 REST 桥：kind="rest-bridge" + manifest 端点清单
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest: Option<serde_json::Value>,
}

const SHOPIFY: &str = include_str!("../../presets/shopify.json");
const WOOCOMMERCE: &str = include_str!("../../presets/woocommerce.json");
const GA4: &str = include_str!("../../presets/ga4.json");

pub fn preset_list() -> Vec<Preset> {
    let mut out = Vec::new();
    for raw in [SHOPIFY, WOOCOMMERCE, GA4] {
        if let Ok(p) = serde_json::from_str::<Preset>(raw) { out.push(p); }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn three_presets_with_trust() {
        let list = preset_list();
        assert_eq!(list.len(), 3);
        assert!(list.iter().any(|p| p.id == "shopify-admin" && p.trust == "community"));
        assert!(list.iter().any(|p| p.id == "ga4" && p.manifest.is_some() && p.kind.as_deref() == Some("rest-bridge")));
        assert!(list.iter().all(|p| p.default_grant == "none"));
        assert!(list.iter().all(|p| p.credentials.iter().all(|c| c.required)));
    }
}
