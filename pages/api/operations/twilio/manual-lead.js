import { prepareManualCallLead } from '../../../../lib/operationsStore';
import { contactPrincipal, prospectPhone, twilioConfig } from '../../../../lib/twilioCommunications';

export default async function manualLead(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).end();
  }

  try {
    const principal = await contactPrincipal(req, res);
    if (!principal) return;
    if (principal.role !== 'admin') return res.status(403).json({ error: 'Administrator access required.' });
    if (!twilioConfig().voice) return res.status(503).json({ error: 'Twilio calling is unavailable.' });

    const { campaignId, phone } = req.body || {};
    const destination = typeof phone === 'string' && phone.length <= 32 ? prospectPhone(phone) : '';
    if (!destination) return res.status(422).json({ error: 'Enter a valid phone number, including the area code.' });
    if (typeof campaignId !== 'string' || !campaignId.trim() || campaignId.length > 80) {
      return res.status(422).json({ error: 'Choose an active campaign.' });
    }

    const { campaign_found, blocked, lead } = await prepareManualCallLead(campaignId, destination);
    if (!campaign_found) return res.status(404).json({ error: 'This campaign is no longer active.' });
    if (blocked || lead?.stage === 'Do Not Call') return res.status(409).json({ error: 'This number is marked Do Not Call.' });
    return res.status(200).json({ lead });
  } catch (error) {
    console.error('Unable to prepare manual call', error.code || error.name);
    return res.status(503).json({ error: 'Unable to prepare the call. Try again.' });
  }
}
