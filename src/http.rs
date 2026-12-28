use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use tauri::State;

pub struct HttpClient {
    follow_redirects: reqwest::Client,
    no_redirects: reqwest::Client,
}

fn tls_config() -> Result<rustls::ClientConfig, String> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    Ok(rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth())
}

impl HttpClient {
    pub fn new() -> Result<Self, String> {
        let tls = tls_config()?;
        let follow_redirects = reqwest::Client::builder()
            .use_preconfigured_tls(tls.clone())
            .build()
            .map_err(|err| format!("failed to create http client: {err}"))?;
        let no_redirects = reqwest::Client::builder()
            .redirect(Policy::none())
            .use_preconfigured_tls(tls)
            .build()
            .map_err(|err| format!("failed to create http client: {err}"))?;
        Ok(Self {
            follow_redirects,
            no_redirects,
        })
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct HttpRequestArgs {
    pub url: String,
    pub method: Option<String>,
    /// Header name/value pairs. A list is used instead of a map so repeated
    /// headers keep their order and multiplicity.
    pub headers: Vec<(String, String)>,
    /// Request body encoded as base64.
    pub body: Option<String>,
    /// Web Fetch `redirect` mode: "follow" (default), "manual" or "error".
    pub redirect: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HttpResponseMeta {
    url: String,
    method: String,
    status_code: u16,
    status_message: String,
    headers: Vec<(String, String)>,
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    fn val(byte: u8) -> Option<u8> {
        match byte {
            b'A'..=b'Z' => Some(byte - b'A'),
            b'a'..=b'z' => Some(byte - b'a' + 26),
            b'0'..=b'9' => Some(byte - b'0' + 52),
            b'+' | b'-' => Some(62),
            b'/' | b'_' => Some(63),
            _ => None,
        }
    }

    let clean: Vec<u8> = input
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    let mut out = Vec::with_capacity(clean.len() / 4 * 3);
    let mut buffer = 0u32;
    let mut bits = 0u8;
    for byte in clean {
        if byte == b'=' {
            break;
        }
        let Some(value) = val(byte) else {
            return Err("invalid base64 request body".to_string());
        };
        buffer = (buffer << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buffer >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

fn frame_response(meta: &HttpResponseMeta, body: &[u8]) -> Result<Vec<u8>, String> {
    let meta_bytes = serde_json::to_vec(meta)
        .map_err(|err| format!("failed to serialize response metadata: {err}"))?;
    let meta_len = u32::try_from(meta_bytes.len())
        .map_err(|_| "http response metadata is too large".to_string())?;
    let mut out = Vec::with_capacity(4 + meta_bytes.len() + body.len());
    out.extend_from_slice(&meta_len.to_be_bytes());
    out.extend_from_slice(&meta_bytes);
    out.extend_from_slice(body);
    Ok(out)
}

fn should_skip_request_header(name: &str) -> bool {
    matches!(
        name,
        "host"
            | "content-length"
            | "connection"
            | "transfer-encoding"
            | "upgrade"
            | "keep-alive"
            | "proxy-connection"
            | "te"
            | "trailer"
    )
}

#[tauri::command]
pub async fn flare_http_request(
    client: State<'_, HttpClient>,
    request: HttpRequestArgs,
) -> Result<tauri::ipc::Response, String> {
    let method_text = request.method.unwrap_or_else(|| "GET".to_string());
    let method = reqwest::Method::from_bytes(method_text.as_bytes())
        .map_err(|err| format!("invalid http method: {err}"))?;

    let mut headers = HeaderMap::new();
    let mut has_user_agent = false;
    for (name, value) in request.headers {
        let lower = name.to_ascii_lowercase();
        if should_skip_request_header(&lower) {
            continue;
        }
        if lower == "user-agent" {
            has_user_agent = true;
        }
        let header_name = HeaderName::from_bytes(lower.as_bytes())
            .map_err(|err| format!("invalid request header name: {err}"))?;
        let header_value = HeaderValue::from_str(&value)
            .map_err(|err| format!("invalid request header value: {err}"))?;
        headers.append(header_name, header_value);
    }
    if !has_user_agent {
        headers.insert(
            reqwest::header::USER_AGENT,
            HeaderValue::from_static("flare-runtime"),
        );
    }

    let redirect_mode = request.redirect.as_deref().unwrap_or("follow");
    let http_client = if redirect_mode == "manual" || redirect_mode == "error" {
        &client.no_redirects
    } else {
        &client.follow_redirects
    };

    let mut builder = http_client.request(method.clone(), &request.url).headers(headers);
    if let Some(body) = request.body {
        builder = builder.body(decode_base64(&body)?);
    }

    let response = builder.send().await.map_err(|err| err.to_string())?;
    let status = response.status();
    let final_url = response.url().to_string();
    let mut response_headers = Vec::new();
    for (name, value) in response.headers() {
        response_headers.push((
            name.as_str().to_ascii_lowercase(),
            String::from_utf8_lossy(value.as_bytes()).into_owned(),
        ));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|err| format!("failed to read http response: {err}"))?;

    let meta = HttpResponseMeta {
        url: final_url,
        method: method.as_str().to_string(),
        status_code: status.as_u16(),
        status_message: status.canonical_reason().unwrap_or_default().to_string(),
        headers: response_headers,
    };
    let framed = frame_response(&meta, &bytes)?;
    Ok(tauri::ipc::Response::new(framed))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_decodes() {
        assert_eq!(decode_base64("").unwrap(), b"");
        assert_eq!(decode_base64("Zg==").unwrap(), b"f");
        assert_eq!(decode_base64("Zm8=").unwrap(), b"fo");
        assert_eq!(decode_base64("Zm9vYmFy").unwrap(), b"foobar");
        assert_eq!(
            decode_base64("AAEC+vv8/f7/").unwrap(),
            [0, 1, 2, 250, 251, 252, 253, 254, 255]
        );
        assert!(decode_base64("not base64!").is_err());
    }

    #[test]
    fn frames_metadata_and_body() {
        let meta = HttpResponseMeta {
            url: "https://example.com/".to_string(),
            method: "GET".to_string(),
            status_code: 200,
            status_message: "OK".to_string(),
            headers: vec![("content-type".to_string(), "text/plain".to_string())],
        };
        let framed = frame_response(&meta, b"hello").unwrap();
        let meta_len = u32::from_be_bytes([framed[0], framed[1], framed[2], framed[3]]) as usize;
        let parsed: serde_json::Value =
            serde_json::from_slice(&framed[4..4 + meta_len]).unwrap();
        assert_eq!(parsed["statusCode"], 200);
        assert_eq!(parsed["url"], "https://example.com/");
        assert_eq!(&framed[4 + meta_len..], b"hello");
    }
}
