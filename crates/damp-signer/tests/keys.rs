use simplicity_damp_signer::{Signer, network::DeploymentNetwork};

#[test]
fn signer_info_debug_redacts_blinding_material_but_serialization_retains_the_descriptor()
-> Result<(), Box<dyn std::error::Error>> {
    let signer = Signer::new(
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        DeploymentNetwork::wharfedale([2; 32]),
    )?;
    let info = signer.info()?;
    let debug = format!("{info:?}");
    let xpub = info
        .descriptor
        .strip_prefix(&format!("tr([{}/86'/1'/0']", info.fingerprint))
        .and_then(|rest| rest.strip_suffix("/<0;1>/*)"))
        .ok_or("expected a BIP86 tr() descriptor")?;
    assert!(xpub.starts_with("tpub"));
    assert!(debug.contains("[REDACTED]"));
    assert!(!debug.contains(&info.descriptor));
    assert!(!debug.contains(xpub));
    let encoded = serde_json::to_value(&info)?;
    assert!(encoded["descriptor"].as_str() == Some(info.descriptor.as_str()));
    Ok(())
}
