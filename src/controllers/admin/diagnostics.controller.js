import { runSmtpDiagnostic } from '../../utils/smtpDiagnostic.js';

export const getSmtpDiagnostics = async (_req, res) => {
  try {
    const result = await runSmtpDiagnostic();
    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'SMTP diagnostic failed unexpectedly.',
      error: {
        name: error?.name || 'Error',
        message: error?.message || 'Unknown error',
      },
    });
  }
};

export default getSmtpDiagnostics;
