export interface DoctorCheck {
  id: string;
  status: 'pass' | 'fail' | 'warn';
  required: boolean;
  message: string;
  code: string;
  explanation: string;
  fix: string;
}

export function described(check: DoctorCheck): DoctorCheck {
  return check;
}
