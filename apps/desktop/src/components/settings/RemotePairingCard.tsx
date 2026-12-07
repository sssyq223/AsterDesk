import { useTranslation } from "react-i18next";
import { Button } from "../ui";

interface RemotePairingCardProps {
  url: string;
  qr?: string;
  code?: string;
  codeExpiresAt?: string;
  expiresAt?: string;
  deviceExpiresAt?: string;
  copied: boolean;
  onCopy: (url: string) => void;
}

export function RemotePairingCard(props: RemotePairingCardProps) {
  const { t } = useTranslation();
  const expiry = (value?: string) => value ? new Date(value).toLocaleString() : t("settings.devices.never");
  return (
    <div className="settings-devices-qr-card">
      {props.qr ? <img className="settings-devices-qr" src={props.qr} alt={t("settings.devices.qrAlt")} /> : null}
      <div className="settings-devices-pairing-info">
        {props.code ? <div className="settings-devices-pairing-code">
          <strong>{t("settings.devices.shortCode", { code: props.code })}</strong>
          <p className="settings-devices-qr-meta">{t("settings.devices.shortCodeExpiry", { expiry: expiry(props.codeExpiresAt) })}</p>
        </div> : null}
        {props.code ? <p className="settings-devices-qr-meta">{t("settings.devices.pairingReuseHint")}</p> : null}
        <div className="settings-devices-pairing-expiry">
          <span>{t("settings.devices.qrExpiry", { expiry: expiry(props.expiresAt) })}</span>
          <span>{t("settings.devices.deviceExpiry", { expiry: expiry(props.deviceExpiresAt) })}</span>
        </div>
        <div className="settings-devices-url"><code>{props.url}</code><Button variant="secondary" type="button" onClick={() => props.onCopy(props.url)}>{props.copied ? t("chat.copied") : t("chat.copy")}</Button></div>
      </div>
    </div>
  );
}
