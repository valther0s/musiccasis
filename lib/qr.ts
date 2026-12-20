import QRCode from "qrcode";

export async function qrSvg(data: string): Promise<string> {
  return QRCode.toString(data, { type: "svg", errorCorrectionLevel: "M", margin: 4 });
}
